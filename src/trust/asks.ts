import type { Db } from "../db/connection.js";
import { ruleRef, sourceRef } from "../domain/ids.js";
import { tombstoneOf } from "../domain/redacted.js";
import { successorOf } from "../domain/replaced.js";
import { dayBoundsInZone, dayInZone } from "../domain/time.js";
import { basisOf } from "./level.js";
import { DECIDABLE_ASK } from "./undecidable.js";

/*
 * Asking the operator (architecture.md §17.6, D445, E-008 V3a): the single writer of `trust_ask` (scope 0052). An ask
 * changes no state of knowledge; it is closed inside the transaction of the decision (`decide()`, `adopt()`) or by the
 * operator's dismissal. Imports nothing of `src/decision/**` (invariant 17.1.2): the decision path calls in, never out.
 */

/** Who asks: the grant kinds `mcp` admits (§5.1). */
export type AskerKind = "person" | "agent";

/** Open asks a person can still decide, and new asks per zone day, of one grant in one scope file (§17.6, limits). */
export const ASK_LIMITS: Readonly<Record<AskerKind, { open: number; day: number }>> = {
  agent: { open: 10, day: 10 },
  person: { open: 20, day: 50 },
};
/** Open asks a person can still decide, of all grants in one scope file. */
export const ASK_SCOPE_OPEN = 200;
/** After a dismissal the rule cannot be asked about for this many days (`ask-cooling`). */
export const ASK_COOLING_DAYS = 7;

const MS_PER_DAY = 86_400_000;

export interface Ask {
  id: number;
  rule_id: string;
  version: number;
  asked_at: string;
}

/** Why an ask is refused (§17.6, errors of `rule_ask_operator`); the tool maps each to its status. */
export type AskRefusal =
  | { code: "not-found" }
  | { code: "redacted" }
  | { code: "superseded"; current: string }
  | { code: "version-outdated"; current: string }
  | { code: "already-confirmed"; current: string }
  | { code: "ask-cooling"; retry_after_days: number }
  /** `retry_after_s` to the next zone midnight for `day`; `null` for `open` and `scope`: no time frees a place there, only what ends the ask or its statement. */
  | { code: "ask-limit"; limit: "open" | "day" | "scope"; retry_after_s: number | null };

export type AskResult = { ok: true; ask: Ask; existing: boolean } | { ok: false; refusal: AskRefusal };

export interface OpenAskInput {
  ruleId: string;
  /** The version the asker read. */
  version: number;
  /** Grant id, `person:<n>` or `agent:<n>`. */
  askedBy: string;
  kind: AskerKind;
  /** Foreign text as `AskReason` (src/trust/schemas.ts) admits it; the CHECK holds the length again. */
  reason: string;
  now: Date;
  zone: string;
}

interface CurrentRow {
  version: number;
  status: string;
  source_id: string;
}

/** Whether the current version may be asked about: proposed, or confirmed without a person (§17.6 "Ask"). */
function askable(db: Db, input: OpenAskInput): AskRefusal | undefined {
  const row = db.prepare("SELECT version, status, source_id FROM current_version WHERE rule_id = ?").get(input.ruleId) as CurrentRow | undefined;
  // Invariant 8: an unknown and a rejected rule give the same answer.
  if (row === undefined || row.status === "rejected") return { code: "not-found" };
  if (tombstoneOf(db, ruleRef(input.ruleId)) !== undefined || tombstoneOf(db, sourceRef(row.source_id)) !== undefined) return { code: "redacted" };
  const current = ruleRef(input.ruleId, row.version);
  // Replaced, retracted or revoked: nothing of it stands to be confirmed, whichever version was read.
  if (row.status === "superseded") return { code: "superseded", current };
  // A proposal replaced by its successor (D393, D410) left the queues: nobody decides it, so it answers like a replaced rule.
  const successor = successorOf(db, input.ruleId);
  if (successor !== undefined) {
    return { code: "superseded", current: successor.id === null || successor.version === null ? current : ruleRef(successor.id, successor.version) };
  }
  if (input.version !== row.version) return { code: "version-outdated", current };
  if (row.status === "proposed") return undefined;
  const basis = basisOf(db, { rule_id: input.ruleId, version: row.version, status: row.status });
  // Only a person's confirmation is final; one no decision led to (`basis` null) is asked like an adoption (#404).
  if (basis === "person" || basis === "operator_on_use") return { code: "already-confirmed", current };
  return undefined;
}

/** A dismissal of this rule less than {@link ASK_COOLING_DAYS} ago, as whole days until it may be asked again. */
function cooling(db: Db, ruleId: string, now: Date): AskRefusal | undefined {
  const dismissed = db.prepare("SELECT max(closed_at) FROM trust_ask WHERE rule_id = ? AND outcome = 'dismissed'").pluck().get(ruleId) as string | null;
  if (dismissed === null) return undefined;
  const left = Date.parse(dismissed) + ASK_COOLING_DAYS * MS_PER_DAY - now.getTime();
  return left > 0 ? { code: "ask-cooling", retry_after_days: Math.ceil(left / MS_PER_DAY) } : undefined;
}

/**
 * The limits of §17.6 in their order. An answer `existing: true` writes nothing, so only the day counts for it; the day
 * counts the grant's answered asks of the zone day from `search_log` (operation `ask_operator`, outcome 200), the one
 * place an `existing` answer leaves a trace. An ask whose statement nobody can decide any more (`undecidableOf`) stays open
 * until a person dismisses it but takes no place, or replaced statements would one day leave no room for a new ask (D500).
 */
function limited(db: Db, input: OpenAskInput, existing: boolean): AskRefusal | undefined {
  const limits = ASK_LIMITS[input.kind];
  const open = (where: string, ...values: string[]): number =>
    db.prepare(`SELECT count(*) FROM trust_ask a ${DECIDABLE_ASK} WHERE a.closed_at IS NULL${where}`).pluck().get(...values) as number;
  if (!existing && open(" AND a.asked_by = ?", input.askedBy) >= limits.open) return { code: "ask-limit", limit: "open", retry_after_s: null };
  const { start, end } = dayBoundsInZone(dayInZone(input.now, input.zone), input.zone);
  const today = db
    .prepare("SELECT count(*) FROM search_log WHERE grant_id = ? AND operation = 'ask_operator' AND outcome = 200 AND at >= ? AND at < ?")
    .pluck()
    .get(input.askedBy, start.toISOString(), end.toISOString()) as number;
  if (today >= limits.day) return { code: "ask-limit", limit: "day", retry_after_s: Math.ceil((end.getTime() - input.now.getTime()) / 1000) };
  if (!existing && open("") >= ASK_SCOPE_OPEN) return { code: "ask-limit", limit: "scope", retry_after_s: null };
  return undefined;
}

/**
 * Files an ask, or answers the open one of the rule (`existing: true`, no second row). Checks in order: the rule (not
 * found, redacted, version, already confirmed), the cooling after a dismissal, then the limits. Run it inside the
 * caller's transaction together with its `search_log` row.
 */
export function openAsk(db: Db, input: OpenAskInput): AskResult {
  const refusal = askable(db, input) ?? cooling(db, input.ruleId, input.now);
  if (refusal !== undefined) return { ok: false, refusal };
  const open = db.prepare("SELECT id, rule_id, version, asked_at FROM trust_ask WHERE rule_id = ? AND closed_at IS NULL").get(input.ruleId) as Ask | undefined;
  const limit = limited(db, input, open !== undefined);
  if (limit !== undefined) return { ok: false, refusal: limit };
  if (open !== undefined) return { ok: true, ask: open, existing: true };
  const askedAt = input.now.toISOString();
  const { lastInsertRowid } = db
    .prepare("INSERT INTO trust_ask (rule_id, version, asked_by, reason, asked_at) VALUES (?, ?, ?, ?, ?)")
    .run(input.ruleId, input.version, input.askedBy, input.reason, askedAt);
  return { ok: true, ask: { id: Number(lastInsertRowid), rule_id: input.ruleId, version: input.version, asked_at: askedAt }, existing: false };
}

/** How an ask ended: a person's decision or dismissal, or the policy's adoption. */
export type AskOutcome = "confirmed" | "rejected" | "dismissed" | "adopted";

/** How the decision path closes the open ask of a rule: a person's decision with its id, or the policy's adoption. */
export type AskClose =
  | { outcome: "confirmed" | "rejected"; decisionId: number; closedBy: string; at: string }
  | { outcome: "adopted"; at: string };

/**
 * Closes the open ask of a rule, if there is one; called only by `decide()` and `adopt()` inside their transaction
 * (§17.6). The trigger `trust_ask_decision` binds the decision to the rule, its kind and its person.
 */
export function closeAsks(db: Db, ruleId: string, close: AskClose): number {
  const person = close.outcome === "adopted" ? { decisionId: null, closedBy: null } : close;
  return db
    .prepare("UPDATE trust_ask SET closed_at = ?, closed_by = ?, outcome = ?, decision_id = ? WHERE rule_id = ? AND closed_at IS NULL")
    .run(close.at, person.closedBy, close.outcome, person.decisionId, ruleId).changes;
}

/** The operator's dismissal of one open ask (approval route, V3a-2): no decision is written. False when it was not open. */
export function dismissAsk(db: Db, askId: number, closedBy: string, at: string): boolean {
  return db
    .prepare("UPDATE trust_ask SET closed_at = ?, closed_by = ?, outcome = 'dismissed' WHERE id = ? AND closed_at IS NULL")
    .run(at, closedBy, askId).changes === 1;
}
