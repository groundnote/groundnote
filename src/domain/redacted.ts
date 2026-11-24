import type { Db } from "../db/connection.js";
import type { RedactionCategory } from "../db/ops-store.js";
import type { TargetKind } from "../db/redaction-columns.js";
import { Redacted, type RedactedMark } from "./schemas.js";

/** For `FROM rule r`: leaves out a redacted rule, which keeps its status (docs/redaction.md 5.6). */
export const RULE_NOT_REDACTED = "NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'rule/' || r.id)";

/**
 * Whether a judge's window over a rule and its source may still leave the server (D471): neither has a tombstone. The
 * port asks it right before every request, after the wait for a place and before a retry, so an erasure committed while
 * the call waited stops text that was built before it.
 */
export function windowSendable(db: Db, ruleId: string, sourceId: string): boolean {
  return targetsSendable(db, [`rule/${ruleId}`, `source/${sourceId}`]);
}

/**
 * Whether text read from `targets` (tombstone targets such as `rule/<id>`, `source/<id>`) may still leave the server
 * (D472): none of them has a tombstone. The check every external judge's caller hands to the port as `stillSendable`.
 */
export function targetsSendable(db: Db, targets: readonly string[]): boolean {
  if (targets.length === 0) return true;
  return db.prepare("SELECT 1 FROM redaction WHERE target IN (SELECT value FROM json_each(?)) LIMIT 1").get(JSON.stringify(targets)) === undefined;
}

/** One tombstone as a read path sees it. Read only: tombstones are written by `src/redaction/**` alone. */
export interface Tombstone {
  id: string;
  target: string;
  category: RedactionCategory;
  decidedBy: string;
  decidedByIdentity: string;
  redactedAt: string;
}

interface TombstoneRow {
  id: string;
  target: string;
  category: RedactionCategory;
  decided_by: string;
  decided_by_identity: string;
  redacted_at: string;
}

export function tombstoneOf(db: Db, target: string): Tombstone | undefined {
  const row = db
    .prepare("SELECT id, target, category, decided_by, decided_by_identity, redacted_at FROM redaction WHERE target = ?")
    .get(target) as TombstoneRow | undefined;
  if (row === undefined) return undefined;
  return {
    id: row.id,
    target: row.target,
    category: row.category,
    decidedBy: row.decided_by,
    decidedByIdentity: row.decided_by_identity,
    redactedAt: row.redacted_at,
  };
}

const COUNTER_DIGITS = /\d+$/;

/**
 * The next `seq` of rule, entity or link: above every row and above every number a tombstone names. After a
 * restore a tombstone can name a row the older copy does not hold; reusing its id would read as redacted for
 * good (docs/redaction.md 3.1).
 */
export function nextSeq(db: Db, kind: "rule" | "entity" | "link"): number {
  const { n } = db.prepare(`SELECT coalesce(max(seq), 0) AS n FROM ${kind}`).get() as { n: number };
  const targets = db.prepare("SELECT target FROM redaction WHERE substr(target, 1, ?) = ?").pluck().all(kind.length + 1, `${kind}/`) as string[];
  return 1 + targets.reduce((max, target) => Math.max(max, Number(COUNTER_DIGITS.exec(target)?.[0] ?? 0)), n);
}

/** `redacted` of a read shape that keeps its frame; `undefined` when the target has no tombstone. */
export function markOf(db: Db, target: string): RedactedMark | undefined {
  const tombstone = tombstoneOf(db, target);
  return tombstone === undefined ? undefined : { at: tombstone.redactedAt, category: tombstone.category };
}

/**
 * The read shape of a redacted target; `undefined` when it has no tombstone. No person: only approval
 * shows who. `ref` differs from the target for what a tombstone covers without naming it (an attachment).
 */
export function redactedRead(db: Db, target: string, ref: string = target): Redacted | undefined {
  const redacted = markOf(db, target);
  return redacted === undefined ? undefined : Redacted.parse({ ref, redacted });
}

export function isRedacted(value: object): value is Redacted {
  return "redacted" in value;
}

/** The redacted ids of one target kind. */
export function redactedIds(db: Db, kind: TargetKind): ReadonlySet<string> {
  const prefix = `${kind}/`;
  const rows = db
    .prepare("SELECT target FROM redaction WHERE substr(target, 1, ?) = ?")
    .all(prefix.length, prefix) as { target: string }[];
  return new Set(rows.map((row) => row.target.slice(prefix.length)));
}
