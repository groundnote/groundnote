import { z } from "zod";
import type { Db } from "../db/connection.js";
import { RULE_ID, ruleRef, scopeOfRuleId } from "../domain/ids.js";
import { decide, type DecideContext, type DecisionError, type DecisionErrorCode } from "./decide.js";

/** The bulk confirmation of rules held for one reason (practice test 2, Q9): approval channel although under `/v1/`. */
export const BULK_DECISION_PATH = "/v1/rules/bulk-decision";

/** At most this many rules in one bulk decision. */
export const BULK_MAX_RULES = 200;

/**
 * The holds a person may confirm as a whole (practice test 2, Q9): a sensitive class set to review in
 * mode B, mode manual, the daily limit. A mandatory exception is never one of them (invariant 12).
 */
const HOLD = /^(?:class-review:[a-z][a-z-]*|mode-manual|daily-limit)$/;

/** Whether a classification basis is a hold a person may confirm as a whole. */
export function isBulkHold(basis: string): boolean {
  return HOLD.test(basis);
}

const VersionedRule = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]*@[1-9]\d{0,8}$/)
  .transform((ref) => {
    const at = ref.lastIndexOf("@");
    return { id: ref.slice(0, at), version: Number(ref.slice(at + 1)) };
  })
  .refine((r) => RULE_ID.test(r.id), "invalid rule id");

export const BulkDecisionRequest = z
  .object({
    scope: z.string().min(1).max(64),
    hold: z.string().regex(HOLD),
    rules: z.array(VersionedRule).min(1).max(BULK_MAX_RULES),
  })
  .strict()
  .refine((r) => r.rules.every((rule) => scopeOfRuleId(rule.id) === r.scope), { message: "every rule must belong to scope", path: ["rules"] })
  .refine((r) => new Set(r.rules.map((rule) => rule.id)).size === r.rules.length, { message: "a rule is named twice", path: ["rules"] });
export type BulkDecisionRequest = z.infer<typeof BulkDecisionRequest>;

/** A refusal of `decide()` for one rule, or of the bulk check before it. */
export type BulkDecisionError = Omit<DecisionError, "code"> & { code: DecisionErrorCode | "mandatory-exception" | "hold-mismatch" };
export type BulkDecided = { ok: true; refs: string[] } | { ok: false; error: BulkDecisionError };

interface Held {
  exceptions: string;
  basis: string;
  outcome: string;
}

/** Thrown inside the transaction so that one refused rule rolls back the rules confirmed before it. */
class Refused extends Error {
  constructor(readonly error: BulkDecisionError) {
    super(error.code);
  }
}

function refusal(db: Db, rule: { id: string; version: number }, hold: string): BulkDecisionError | null {
  const held = db.prepare("SELECT exceptions, basis, outcome FROM classification WHERE rule_id = ? AND version = ?").get(rule.id, rule.version) as Held | undefined;
  const current = ruleRef(rule.id, rule.version);
  if (held !== undefined && (JSON.parse(held.exceptions) as unknown[]).length > 0) return { status: 409, code: "mandatory-exception", current };
  if (held?.outcome !== "review" || held.basis !== hold) return { status: 409, code: "hold-mismatch", current };
  return null;
}

/**
 * Confirms every named rule held for `hold`, each through `decide()` as a person's confirm with the
 * reason `bulk:<hold>`, or none: a mandatory exception, another hold, a changed version or any other
 * refusal of one rule rolls the whole call back. The caller logs the access.
 */
export function bulkConfirm(db: Db, request: BulkDecisionRequest, context: DecideContext): BulkDecided {
  try {
    const refs = db.transaction((): string[] =>
      request.rules.map((rule) => {
        const refused = refusal(db, rule, request.hold);
        if (refused !== null) throw new Refused(refused);
        const outcome = decide(db, rule.id, { decision: "confirm", version: rule.version, reason: `bulk:${request.hold}` }, context);
        if (!outcome.ok) throw new Refused(outcome.error);
        return outcome.decided.ref;
      }),
    )();
    return { ok: true, refs };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, error: error.error };
    throw error;
  }
}
