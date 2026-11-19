import type { Db } from "../db/connection.js";
import { ruleRef, sourceRef } from "../domain/ids.js";
import { scopeKeyedReader, type KeyedReader } from "../domain/keyed-opposites.js";
import { replacedOf } from "../domain/provenance.js";
import { tombstoneOf } from "../domain/redacted.js";
import type { AskerKind } from "../trust/asks.js";
import { basisOf, conflictsOf, exceptionsOf as shownExceptionsOf, trustOf, type HeadStatus } from "../trust/level.js";
import type { Trust } from "../trust/schemas.js";
import { usesOfRules } from "../trust/uses.js";

/*
 * What the approval pages read of `trust_ask` (architecture.md §17.6 "Approval channel", D445, E-008 V3a-2). Reads only;
 * the single writer stays `src/trust/asks.ts`.
 */

export type AskOutcome = "confirmed" | "rejected" | "dismissed" | "adopted";

export interface AskView {
  id: number;
  ruleId: string;
  /** The version the asker read. */
  version: number;
  askedBy: string;
  askerKind: AskerKind;
  /** Foreign text; the view neutralizes and frames it. */
  reason: string;
  askedAt: string;
  closedAt: string | null;
  closedBy: string | null;
  outcome: AskOutcome | null;
}

/**
 * Why nobody can decide the statement any more (S3 of V3a-1), so the ask can only be dismissed: redacted, superseded,
 * rejected, or a proposal replaced (D393, D410) by its successor (`by`) after it expired or by a newer source version.
 */
export type Undecidable =
  | { cause: "redacted" | "superseded" | "rejected" }
  | { cause: "expired" | "source-version"; by: string | null; sourceVersion: number | null };

export interface OpenAskView extends AskView {
  current: { version: number; status: string; statement: string; quote: string; saidAt: string; sourceLink: string | null };
  /** Null where nothing stands to be read: a redacted or rejected statement. */
  trust: Trust | null;
  /** The mandatory exceptions of the newest classification up to the current version (approval-modes.md §5.4). */
  exceptions: string[];
  /** Why each enabled trust ground failed, from the same classification (`trust_bases`, §17.3, V7c-3); empty where none was asked. */
  trustBases: string[];
  uses7d: number;
  undecidable: Undecidable | null;
}

interface AskRow {
  id: number;
  rule_id: string;
  version: number;
  asked_by: string;
  reason: string;
  asked_at: string;
  closed_at: string | null;
  closed_by: string | null;
  outcome: AskOutcome | null;
}

interface CurrentRow {
  version: number;
  status: string;
  statement: string;
  quote: string;
  said_at: string;
  source_id: string;
  source_link: string | null;
}

const ASK_COLUMNS = "id, rule_id, version, asked_by, reason, asked_at, closed_at, closed_by, outcome";

function view(row: AskRow): AskView {
  return {
    id: row.id,
    ruleId: row.rule_id,
    version: row.version,
    askedBy: row.asked_by,
    askerKind: row.asked_by.startsWith("person:") ? "person" : "agent",
    reason: row.reason,
    askedAt: row.asked_at,
    closedAt: row.closed_at,
    closedBy: row.closed_by,
    outcome: row.outcome,
  };
}

function undecidableOf(db: Db, ruleId: string, current: CurrentRow): Undecidable | null {
  if (tombstoneOf(db, ruleRef(ruleId)) !== undefined || tombstoneOf(db, sourceRef(current.source_id)) !== undefined) return { cause: "redacted" };
  if (current.status === "superseded" || current.status === "rejected") return { cause: current.status };
  const replaced = replacedOf(db, ruleId);
  return replaced === null ? null : { cause: replaced.cause, by: replaced.by, sourceVersion: replaced.source_version };
}

/** The mandatory exceptions and the trust bases of the newest classification up to `version`. */
function classifiedOf(db: Db, ruleId: string, version: number): { exceptions: string[]; trustBases: string[] } {
  const stored = db.prepare("SELECT exceptions, trust_bases FROM classification WHERE rule_id = ? AND version <= ? ORDER BY id DESC LIMIT 1").get(ruleId, version) as
    | { exceptions: string; trust_bases: string }
    | undefined;
  return stored === undefined ? { exceptions: [], trustBases: [] } : { exceptions: JSON.parse(stored.exceptions) as string[], trustBases: JSON.parse(stored.trust_bases) as string[] };
}

const HEAD_STATUSES: readonly string[] = ["confirmed", "proposed", "superseded"] satisfies HeadStatus[];

function isHead(status: string): status is HeadStatus {
  return HEAD_STATUSES.includes(status);
}

/** `trust` as a search reads it (§17.2), with the held conflicts named: the page shows what is held for a person. */
function trustOfHead(db: Db, ruleId: string, current: CurrentRow, undecidable: Undecidable | null, keyed: KeyedReader): Trust | null {
  if (undecidable?.cause === "redacted" || !isHead(current.status)) return null;
  const row = { rule_id: ruleId, version: current.version, status: current.status };
  return trustOf(current.status, basisOf(db, row), conflictsOf(db, ruleId, "all", keyed), shownExceptionsOf(db, row));
}

/**
 * The open asks of one scope file, most used first (`uses_7d`, §17.7), then oldest, then by id. An ask on a statement
 * nobody can decide any more stays listed with its cause, so a person can dismiss it (S3 of V3a-1). One read of the
 * keyed statements and one of `search_log` serve the whole page (V2 S1), at most `ASK_SCOPE_OPEN` asks.
 */
export function openAsks(db: Db, now: Date, zone: string): OpenAskView[] {
  const rows = db.prepare(`SELECT ${ASK_COLUMNS} FROM trust_ask WHERE closed_at IS NULL`).all() as AskRow[];
  const current = db.prepare(
    "SELECT c.version, c.status, c.statement, c.quote, c.said_at, c.source_id, s.link AS source_link FROM current_version c LEFT JOIN current_source s ON s.id = c.source_id WHERE c.rule_id = ?",
  );
  const keyed = scopeKeyedReader(db);
  const uses = usesOfRules(db, rows.map((row) => row.rule_id), now, zone);
  const asks = rows.map((row): OpenAskView => {
    const head = current.get(row.rule_id) as CurrentRow;
    const undecidable = undecidableOf(db, row.rule_id, head);
    return {
      ...view(row),
      current: {
        version: head.version,
        status: head.status,
        statement: head.statement,
        quote: head.quote,
        saidAt: head.said_at,
        // Like the rule page, which shows only the tombstone: an erased rule or source leads nowhere outside.
        sourceLink: undecidable?.cause === "redacted" ? null : head.source_link,
      },
      trust: trustOfHead(db, row.rule_id, head, undecidable, keyed),
      ...classifiedOf(db, row.rule_id, head.version),
      uses7d: uses.get(row.rule_id) ?? 0,
      undecidable,
    };
  });
  return asks.sort((a, b) => b.uses7d - a.uses7d || a.askedAt.localeCompare(b.askedAt) || a.id - b.id);
}

/** Every ask of one rule, open and closed, oldest first: the block "Asked by agents" of the rule page. */
export function asksOfRule(db: Db, ruleId: string): AskView[] {
  return (db.prepare(`SELECT ${ASK_COLUMNS} FROM trust_ask WHERE rule_id = ? ORDER BY id`).all(ruleId) as AskRow[]).map(view);
}

/** The count of open asks of one scope file, for `GET /approval`. */
export function openAskCount(db: Db): number {
  return db.prepare("SELECT count(*) FROM trust_ask WHERE closed_at IS NULL").pluck().get() as number;
}

/** One ask of this scope file by id; undefined when the file has none with it (an id of another scope file is unknown here). */
export function askById(db: Db, id: number): AskView | undefined {
  const row = db.prepare(`SELECT ${ASK_COLUMNS} FROM trust_ask WHERE id = ?`).get(id) as AskRow | undefined;
  return row === undefined ? undefined : view(row);
}
