import { handoffKey, HandoffItem, OutboundEntry, type HandoffConnector, type HandoffStatusEvent } from "../contracts/connector.js";
import { DETAILS, type EntryRef } from "../contracts/kinds.js";
import type { EntryReadPort, EntryStatePort, HandoffPort, HandoffResult } from "../contracts/ports.js";
import type { Db } from "../db/connection.js";
import { REDACTED_TEXT } from "../db/redaction-columns.js";
import { tombstoneOf } from "../domain/redacted.js";
import { parseEntityRef } from "../graph/ids.js";
import { loadEntity } from "../graph/read.js";

/** The one handoff target of a scope (§7: at most one), as the integration builds it from the config. */
export interface HandoffTarget {
  /** The connector id of the config, written to `outbound_log.connector`. */
  id: string;
  system: string;
  connector: HandoffConnector;
  /** Foreign status, lower case, to the state it stands for; anything else changes nothing. */
  statusMap: Readonly<Record<string, "open" | "done" | "dropped">>;
}

export interface HandoffDeps {
  scopes: { open(scope: string): Db };
  entries: EntryReadPort;
  state: EntryStatePort;
  target(scope: string): HandoffTarget | null;
  now: () => Date;
}

interface LogRow {
  key: string;
  connector: string;
  system: string;
  entry: string;
  state: "pending" | "created" | "failed";
  external_ref: string | null;
  attempts: number;
  updated_at: string;
}

const unversioned = (ref: string): string => ref.replace(/@\d+$/, "");

function toEntry(row: LogRow): OutboundEntry {
  return OutboundEntry.parse({ key: row.key, connector: row.connector, entry: row.entry, state: row.state, external_ref: row.external_ref, attempts: row.attempts, updated_at: row.updated_at });
}

/**
 * The handoff path (docs/memory.md §7, `HandoffPort`). Only a confirmed, open commitment goes, and it
 * carries `HandoffItem` and nothing else. The ledger row comes first, `findByKey` before every attempt,
 * `create` only then, so a lost answer never creates a second task. After the handoff the foreign
 * system is the truth for the status; a change reaches `state` only through `EntryStatePort`.
 */
export class HandoffService implements HandoffPort {
  constructor(private readonly deps: HandoffDeps) {}

  private row(db: Db, key: string): LogRow | undefined {
    return db.prepare("SELECT * FROM outbound_log WHERE key = ?").get(key) as LogRow | undefined;
  }

  /** The item of a commitment that may go, or the refusal; never anything of its quote or links. */
  private async itemOf(db: Db, scope: string, commitment: EntryRef): Promise<HandoffItem | "not-confirmed" | "not-open"> {
    const entry = await this.deps.entries.get(scope, commitment);
    if (entry === null || "redacted" in entry || entry.line.kind !== "commitment" || entry.line.origin === "proposed") return "not-confirmed";
    const details = DETAILS.commitment.safeParse(entry.details);
    if (!details.success || details.data.state !== "open") return "not-open";
    const debtor = details.data.debtor;
    const id = parseEntityRef(debtor)?.id;
    const row = id === undefined ? undefined : loadEntity(db, id);
    // the entity a commitment names exists in the graph; its id stands in only if the graph lost it
    const name = tombstoneOf(db, debtor) !== undefined ? REDACTED_TEXT : (row?.name ?? id ?? debtor);
    return HandoffItem.parse({ statement: entry.line.statement, due: details.data.due === "none" ? null : details.data.due, debtor: { entity: debtor, name: name.slice(0, 200) }, ref: entry.line.ref });
  }

  async handoff(scope: string, commitment: EntryRef): Promise<HandoffResult> {
    const target = this.deps.target(scope);
    if (target === null) return { outcome: "refused", code: "no-target" };
    const db = this.deps.scopes.open(scope);
    const key = handoffKey(scope, commitment);
    const known = this.row(db, key);
    if (known?.state === "created" && known.external_ref !== null) {
      // the mark is idempotent: a run that failed after the ledger said created repeats it here
      await this.deps.state.markHandedOff(scope, commitment, { system: known.system, ref: known.external_ref });
      return { outcome: "already-there", external_ref: known.external_ref };
    }
    const item = await this.itemOf(db, scope, commitment);
    if (typeof item === "string") return { outcome: "refused", code: item };
    const at = this.deps.now().toISOString();
    db.prepare(
      `INSERT INTO outbound_log (key, connector, system, entry, state, external_ref, attempts, updated_at) VALUES (?, ?, ?, ?, 'pending', NULL, 1, ?)
         ON CONFLICT (key) DO UPDATE SET attempts = attempts + 1, updated_at = excluded.updated_at`,
    ).run(key, target.id, target.system, unversioned(commitment), at);
    const found = await target.connector.findByKey(key);
    if (found !== null) {
      await this.created(db, scope, key, commitment, target, found);
      return { outcome: "already-there", external_ref: found };
    }
    const created = await target.connector.create(item, key);
    await this.created(db, scope, key, commitment, target, created);
    return { outcome: "created", external_ref: created };
  }

  private async created(db: Db, scope: string, key: string, commitment: EntryRef, target: HandoffTarget, ref: string): Promise<void> {
    db.prepare("UPDATE outbound_log SET state = 'created', connector = ?, system = ?, external_ref = ?, updated_at = ? WHERE key = ?").run(target.id, target.system, ref, this.deps.now().toISOString(), key);
    await this.deps.state.markHandedOff(scope, commitment, { system: target.system, ref });
  }

  /**
   * A foreign task writer created the task: the commitment leaves `handoff=pending`, whatever version it named.
   * A row of this scope's own connector, created or still in flight, stays the one on record; a report never replaces it.
   */
  async report(scope: string, commitment: EntryRef, external: { system: string; ref: string }): Promise<void> {
    const db = this.deps.scopes.open(scope);
    const key = handoffKey(scope, commitment);
    const at = this.deps.now().toISOString();
    const written = db
      .prepare(
        `INSERT INTO outbound_log (key, connector, system, entry, state, external_ref, attempts, updated_at) VALUES (?, ?, ?, ?, 'created', ?, 0, ?)
           ON CONFLICT (key) DO UPDATE SET state = 'created', connector = excluded.connector, system = excluded.system, external_ref = excluded.external_ref, updated_at = excluded.updated_at
           WHERE outbound_log.connector LIKE 'report:%'`,
      )
      .run(key, `report:${external.system}`.slice(0, 40), external.system, unversioned(commitment), external.ref, at);
    if (written.changes === 0) return;
    await this.deps.state.markHandedOff(scope, commitment, external);
  }

  /**
   * A dated status of a task this scope handed off. Only a status the target maps changes `state`; a
   * due date that moved stays with the task, because moving a commitment's due date is a supersede that
   * a person decides (docs/memory.md §3).
   */
  async statusChanged(scope: string, event: HandoffStatusEvent): Promise<void> {
    if (event.change.field !== "status") return;
    const target = this.deps.target(scope);
    if (target?.system !== event.system) return;
    const db = this.deps.scopes.open(scope);
    // only a task the target's connector created itself; a reported task belongs to its own writer
    const row = db
      .prepare("SELECT * FROM outbound_log WHERE system = ? AND external_ref = ? AND connector = ? AND state = 'created'")
      .get(event.system, event.external_ref, target.id) as LogRow | undefined;
    if (row === undefined) return;
    const status = event.change.value.toLowerCase();
    if (!Object.hasOwn(target.statusMap, status)) return;
    const state = target.statusMap[status];
    if (state === undefined) return;
    await this.deps.state.setCommitmentState(scope, row.entry, state, { by: "event", system: event.system, external_ref: event.external_ref, at: event.at });
  }

  outbound(scope: string, commitment: EntryRef): Promise<OutboundEntry | null> {
    const row = this.row(this.deps.scopes.open(scope), handoffKey(scope, commitment));
    return Promise.resolve(row === undefined ? null : toEntry(row));
  }

  /** What the reconciliation reads: every task this scope created, by its target's system. */
  handedOff(scope: string): readonly { entry: string; external_ref: string }[] {
    const target = this.deps.target(scope);
    if (target === null) return [];
    return this.deps.scopes
      .open(scope)
      .prepare("SELECT entry, external_ref FROM outbound_log WHERE state = 'created' AND system = ? AND connector = ?")
      .all(target.system, target.id) as { entry: string; external_ref: string }[];
  }
}
