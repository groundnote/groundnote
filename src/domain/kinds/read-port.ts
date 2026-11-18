import type { KindsConfig } from "../../config/memory/kinds.js";
import type { EntryKind, EntryRef } from "../../contracts/kinds.js";
import { EntryLine, SourceKind } from "../../contracts/output.js";
import { conflictsOf, heldFromDefaultView, trustOf, type ConflictView, type HeadStatus } from "../../trust/level.js";
import type { EntryFilter, EntryReadPort, RenderableEntry } from "../../contracts/ports.js";
import type { Db } from "../../db/connection.js";
import { parseRuleRef, ruleRef } from "../ids.js";
import { redactedIds, redactedRead, tombstoneOf } from "../redacted.js";
import type { Redacted } from "../schemas.js";
import { currentResolver } from "../../identity/current.js";
import { detailEntities } from "./details.js";
import { readStoredReading } from "./reading.js";
import { CONFIRMED_LINK, POINTS_AT, recheckDue, recheckFacts } from "./recheck.js";

/**
 * `EntryReadPort` (docs/memory.md §3, §12): the one reader of `details` and `reading`. A redacted entry
 * leaves every list and answers its tombstone on `get`; a list shows current versions only.
 */

export interface EntryReadDeps {
  /** The scope file; the port never opens a scope the caller does not name. */
  open(scope: string): Db;
  now(): Date;
  kinds: KindsConfig;
  /** `recheck_after_days`, which a rule follows while `memory.kinds.rule.recheck_days` is unset (D279). */
  recheckAfterDays: number;
}

interface VersionRow {
  rule_id: string;
  version: number;
  kind: EntryKind;
  statement: string;
  said_at: string;
  status: "proposed" | "confirmed" | "superseded" | "rejected";
  details: string | null;
  reading: string | null;
  speaker: string | null;
  source_id: string;
  source_kind: string;
  source_title: string | null;
}

/** A version a list or `get` renders: a rejected one never heads (invariant 8), `get` answers null for it. */
type ShownRow = VersionRow & { status: HeadStatus };

const VERSION_COLUMNS = `v.rule_id, v.version, v.kind, v.statement, v.said_at, v.status, v.details, v.reading, v.speaker, v.source_id,
  s.kind AS source_kind, s.title AS source_title`;

const ENTRY_END = (end: "from_ref" | "to_ref") => `(l.${end} = 'rule/' || ? OR l.${end} GLOB 'rule/' || ? || '@*')`;

const STATEFUL = new Set<EntryKind>(["commitment", "question"]);

function parsedDetails(row: VersionRow): unknown {
  return row.details === null ? null : JSON.parse(row.details);
}

function stateOf(details: unknown): string | null {
  if (details === null || typeof details !== "object") return null;
  const state = (details as { state?: unknown }).state;
  return typeof state === "string" ? state : null;
}

export class KindsEntryReadPort implements EntryReadPort {
  constructor(private readonly deps: EntryReadDeps) {}

  list(filter: EntryFilter): Promise<readonly RenderableEntry[]> {
    const db = this.deps.open(filter.scope);
    const redacted = redactedIds(db, "rule");
    const statuses = filter.includeProposed ? "('confirmed','proposed')" : "('confirmed')";
    const open = filter.openProposalsOnly === true ? " AND (v.status <> 'proposed' OR EXISTS (SELECT 1 FROM open_proposal o WHERE o.rule_id = v.rule_id AND o.version = v.version))" : "";
    const rows = db
      .prepare(
        `SELECT ${VERSION_COLUMNS} FROM rule r JOIN current_version v ON v.rule_id = r.id JOIN current_source s ON s.id = v.source_id
          WHERE v.status IN ${statuses}${open} ORDER BY v.said_at, r.seq`,
      )
      .all() as ShownRow[];
    const below = filter.entity === undefined ? null : this.descendants(db, filter.entity);
    const current = currentResolver(db);
    // a list that shows the proposals the default view holds may name them as conflicts too (S3)
    const view: ConflictView = filter.includeProposed && filter.defaultView !== true ? "all" : "default";
    const out: RenderableEntry[] = [];
    for (const row of rows) {
      if (out.length >= filter.limit) break;
      if (redacted.has(row.rule_id) || !this.matches(db, filter, row)) continue;
      let via: string[] | null = null;
      if (below !== null && filter.entity !== undefined) {
        const hit = this.entityHit(db, row, below, current);
        if (hit === undefined) continue;
        via = hit === filter.entity ? null : this.pathBelow(db, filter.entity, hit);
      }
      // after the entity match: the hold reads decisions and policy, a row of another entity never needs it
      if (filter.defaultView === true && row.status === "proposed" && heldFromDefaultView(db, row.rule_id, row.version)) continue;
      out.push(this.renderable(db, row, via, view));
    }
    return Promise.resolve(out);
  }

  get(scope: string, ref: EntryRef): Promise<RenderableEntry | Redacted | null> {
    const parsed = parseRuleRef(ref);
    if (parsed?.scope !== scope) return Promise.resolve(null);
    const db = this.deps.open(scope);
    if (db.prepare("SELECT 1 FROM rule WHERE id = ?").get(parsed.id) === undefined) return Promise.resolve(null);
    const tombstone = redactedRead(db, ruleRef(parsed.id));
    if (tombstone !== undefined) return Promise.resolve(tombstone);
    const version = parsed.version ?? (db.prepare("SELECT max(version) FROM rule_version WHERE rule_id = ?").pluck().get(parsed.id) as number);
    const row = db
      .prepare(`SELECT ${VERSION_COLUMNS} FROM rule_version v JOIN current_source s ON s.id = v.source_id WHERE v.rule_id = ? AND v.version = ?`)
      .get(parsed.id, version) as VersionRow | undefined;
    // A rejected version was never a statement of the scope; `EntryOrigin` has no word for it.
    if (row === undefined || row.status === "rejected") return Promise.resolve(null);
    return Promise.resolve(this.renderable(db, { ...row, status: row.status }, null, "default"));
  }

  private matches(db: Db, filter: EntryFilter, row: VersionRow): boolean {
    if (filter.kinds !== undefined && !filter.kinds.includes(row.kind)) return false;
    const day = row.said_at.slice(0, 10);
    if (filter.from !== undefined && day < filter.from) return false;
    if (filter.to !== undefined && day > filter.to) return false;
    const details = parsedDetails(row);
    if (filter.states !== undefined) {
      const state = STATEFUL.has(row.kind) ? stateOf(details) : null;
      if (state === null || !filter.states.includes(state)) return false;
    }
    if (filter.handoffPending === true) {
      if (row.kind !== "commitment" || row.status !== "confirmed" || stateOf(details) !== "open") return false;
      if (this.everHandedOff(db, row.rule_id)) return false;
    }
    return true;
  }

  private everHandedOff(db: Db, ruleId: string): boolean {
    return db.prepare("SELECT 1 FROM rule_version WHERE rule_id = ? AND json_extract(details, '$.handoff') IS NOT NULL").get(ruleId) !== undefined;
  }

  /** The entity and its descendants as refs, each with its depth below it. */
  private descendants(db: Db, entity: string): ReadonlyMap<string, number> {
    const rows = db
      .prepare("SELECT descendant_id, depth FROM entity_closure WHERE ancestor_id = ?")
      .all(entity.slice("entity/".length)) as { descendant_id: string; depth: number }[];
    return new Map(rows.map((row) => [`entity/${row.descendant_id}`, row.depth]));
  }

  /**
   * The nearest entity below the filter that the entry names in `details` or hangs on through a confirmed link,
   * each name read as what it stands for now: a merge leaves `details` as written (docs/memory.md §4).
   */
  private entityHit(db: Db, row: VersionRow, below: ReadonlyMap<string, number>, current: (ref: string) => string): string | undefined {
    const linked = db
      .prepare(
        `SELECT l.to_ref AS ref FROM link l WHERE l.to_ref GLOB 'entity/*' AND ${ENTRY_END("from_ref")} AND ${CONFIRMED_LINK}
         UNION SELECT l.from_ref FROM link l WHERE l.from_ref GLOB 'entity/*' AND ${ENTRY_END("to_ref")} AND ${CONFIRMED_LINK}`,
      )
      .pluck()
      .all(row.rule_id, row.rule_id, row.rule_id, row.rule_id) as string[];
    const named = [...detailEntities(row.kind, parsedDetails(row)), ...linked].map(current);
    let best: string | undefined;
    for (const ref of named) {
      const depth = below.get(ref);
      if (depth !== undefined && (best === undefined || depth < (below.get(best) ?? Infinity))) best = ref;
    }
    return best;
  }

  /** Names from the first child below `ancestor` down to `descendant`, along the current parents. */
  private pathBelow(db: Db, ancestor: string, descendant: string): string[] {
    const read = db.prepare(
      `SELECT name, parent_id FROM entity_version WHERE id = ? AND version = (SELECT max(version) FROM entity_version WHERE id = ?)`,
    );
    const top = ancestor.slice("entity/".length);
    const names: string[] = [];
    let id: string | null = descendant.slice("entity/".length);
    while (id !== null && id !== top && names.length < 32) {
      const entity = read.get(id, id) as { name: string; parent_id: string | null } | undefined;
      if (entity === undefined) break;
      names.unshift(entity.name);
      id = entity.parent_id;
    }
    return names;
  }

  private renderable(db: Db, row: ShownRow, via: string[] | null, view: ConflictView): RenderableEntry {
    const sourceRedacted = tombstoneOf(db, `source/${row.source_id}`) !== undefined;
    const decided = this.decisionOf(db, row);
    const line = EntryLine.parse({
      ref: ruleRef(row.rule_id, row.version),
      kind: row.kind,
      statement: row.statement,
      said_at: row.said_at,
      source_kind: SourceKind.parse(row.source_kind),
      origin: row.status === "proposed" ? "proposed" : decided === "auto" ? "auto-adopted" : "person-confirmed",
      recheck: this.recheck(db, row),
      corroborated_by: db
        .prepare(`SELECT count(*) FROM link l WHERE l.type = 'corroborates' AND ${POINTS_AT} AND ${CONFIRMED_LINK}`)
        .pluck()
        .get(row.rule_id, row.rule_id) as number,
      via,
      trust: trustOf(row.status, decided === undefined ? null : { kind: decided === "auto" ? "auto" : "person" }, conflictsOf(db, row.rule_id, view)),
    });
    return {
      line,
      details: this.detailsOf(db, row),
      reading: readStoredReading(row.reading),
      speaker: row.speaker,
      sourceTitle: sourceRedacted ? null : row.source_title,
    };
  }

  /**
   * A tombstone of the source empties `details` and leaves the entry (docs/memory.md §3): the reader answers
   * the `Redacted` shape of that tombstone, never a bare null that looks like a kind without fields.
   */
  private detailsOf(db: Db, row: VersionRow): unknown {
    if (row.details !== null || row.kind === "rule" || row.kind === "note") return parsedDetails(row);
    return redactedRead(db, `source/${row.source_id}`) ?? null;
  }

  /** The origin of the newest `confirm` or `review` decision up to this version; none for a proposal. */
  private decisionOf(db: Db, row: ShownRow): "grant" | "auto" | undefined {
    if (row.status === "proposed") return undefined;
    return db
      .prepare("SELECT origin FROM decision WHERE rule_id = ? AND kind IN ('confirm','review') AND coalesce(new_version, version) <= ? ORDER BY id DESC LIMIT 1")
      .pluck()
      .get(row.rule_id, row.version) as "grant" | "auto" | undefined;
  }

  private recheck(db: Db, row: VersionRow): boolean {
    const facts = recheckFacts(db, row.rule_id);
    return facts !== null && recheckDue(facts, this.deps.kinds, this.deps.recheckAfterDays, this.deps.now().toISOString().slice(0, 10));
  }
}
