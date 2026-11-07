import { recheckDaysOf, type KindsConfig } from "../../config/memory/kinds.js";
import type { EntryKind } from "../../contracts/kinds.js";
import type { Db } from "../../db/connection.js";
import { daysBetween } from "../time.js";

/** A link counts once a person confirmed it, code made it, or the policy adopted it and no person rejected it. */
export const CONFIRMED_LINK = `(l.valid_to IS NULL AND (l.origin <> 'proposed'
  OR (SELECT r.verdict FROM review r WHERE r.target = 'link/' || l.id ORDER BY r.seq DESC LIMIT 1) = 'confirm'
  OR ((SELECT r.verdict FROM review r WHERE r.target = 'link/' || l.id ORDER BY r.seq DESC LIMIT 1) IS NULL
      AND EXISTS (SELECT 1 FROM structure_adoption s WHERE s.target = 'link/' || l.id))))`;

/** Both the versionless and every versioned ref of the entry `?`, as the target of a link. */
export const POINTS_AT = "(l.to_ref = 'rule/' || ? OR l.to_ref GLOB 'rule/' || ? || '@*')";

export interface RecheckFacts {
  kind: EntryKind;
  /**
   * Last confirmation of the statement: a person's or the policy's `confirm` or `review`. A state change
   * writes a new confirmed version too, but it proves the state, not the statement, so it is no confirmation.
   */
  confirmedAt: string;
  /** Latest confirmed `corroborates` link onto it: a second source resets the clock (docs/memory.md §6). */
  corroboratedAt: string | null;
  /** A younger confirmed fact or trait on the same subject and key says another value (§3). */
  keyContradicted: boolean;
  /** A commitment or question holds only while its `state` is `open`; every other kind holds anyway. */
  open: boolean;
  /** A commitment with a due date goes overdue instead; only one without asks again after its period (§3). */
  due: boolean;
}

/** Whether the head carries `recheck` (P7): only then the agent asks "still valid?". */
export function recheckDue(facts: RecheckFacts, kinds: KindsConfig, recheckAfterDays: number, today: string): boolean {
  if (!facts.open) return false;
  if (facts.keyContradicted) return true;
  if (facts.due) return false;
  const days = recheckDaysOf(kinds, facts.kind, recheckAfterDays);
  if (days === null) return false;
  const last = facts.corroboratedAt !== null && facts.corroboratedAt > facts.confirmedAt ? facts.corroboratedAt : facts.confirmedAt;
  return daysBetween(last.slice(0, 10), today) >= days;
}

/** The facts of `recheckDue` for one stored entry; null unless its current version is confirmed. */
export function recheckFacts(db: Db, ruleId: string): RecheckFacts | null {
  const row = db.prepare("SELECT kind, said_at, details, status FROM current_version WHERE rule_id = ?").get(ruleId) as
    | { kind: EntryKind; said_at: string; details: string | null; status: string }
    | undefined;
  if (row?.status !== "confirmed") return null;
  const decided = db.prepare("SELECT max(decided_at) FROM decision WHERE rule_id = ? AND kind IN ('confirm','review')").pluck().get(ruleId) as string | null;
  // A version confirmed without a decision row (a migrated store) counts from its first confirmed version.
  const confirmedAt =
    decided ?? (db.prepare("SELECT min(changed_at) FROM rule_version WHERE rule_id = ? AND status = 'confirmed'").pluck().get(ruleId) as string);
  const corroboratedAt = db
    .prepare(`SELECT max(l.valid_from) FROM link l WHERE l.type = 'corroborates' AND ${POINTS_AT} AND ${CONFIRMED_LINK}`)
    .pluck()
    .get(ruleId, ruleId) as string | null;
  const details = row.details === null ? {} : (JSON.parse(row.details) as { state?: unknown; due?: unknown });
  return {
    kind: row.kind,
    confirmedAt,
    corroboratedAt,
    keyContradicted: youngerKeyedValue(db, ruleId, row),
    open: details.state === undefined || details.state === "open",
    due: row.kind === "commitment" && typeof details.due === "string" && details.due !== "none",
  };
}

const SUBJECT_OF: Readonly<Partial<Record<EntryKind, string>>> = { fact: "subject", trait: "person" };

function youngerKeyedValue(db: Db, ruleId: string, row: { kind: EntryKind; said_at: string; details: string | null }): boolean {
  const holder = SUBJECT_OF[row.kind];
  if (holder === undefined || row.details === null) return false;
  const details = JSON.parse(row.details) as Record<string, unknown>;
  if (typeof details.key !== "string" || typeof details[holder] !== "string") return false;
  return (
    db
      .prepare(
        `SELECT 1 FROM current_version c WHERE c.status = 'confirmed' AND c.kind = ? AND c.rule_id <> ? AND c.said_at > ?
          AND json_extract(c.details, '$.${holder}') = ? AND json_extract(c.details, '$.key') = ? AND json_extract(c.details, '$.value') IS NOT ? LIMIT 1`,
      )
      .get(row.kind, ruleId, row.said_at, details[holder], details.key, details.value) !== undefined
  );
}
