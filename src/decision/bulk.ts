import { z } from "zod";
import { MANDATORY_EXCEPTIONS, type MandatoryException } from "../config/approval.js";
import type { Db } from "../db/connection.js";
import { RULE_ID, ruleRef, scopeOfRuleId } from "../domain/ids.js";
import { todayIn } from "../domain/time.js";
import { decide, notAttest, notDiscard, type DecideContext, type DecisionError, type DecisionErrorCode } from "./decide.js";

/** The bulk decision on rules held for one reason (practice test 2, Q9; P3, D392): approval channel although under `/v1/`. */
export const BULK_DECISION_PATH = "/v1/rules/bulk-decision";

/** The bulk revoke of adoptions without a person from `/approval/auto` (D478): approval channel although under `/v1/`. */
export const BULK_REVOKE_PATH = "/v1/rules/bulk-revoke";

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

/**
 * The first mandatory exceptions whose proposals a person may reject as a whole (P3, D392): every one a
 * proposal can be held by. `secret` never stores a proposal and `large-subtree` holds structure, not rules.
 * Rejecting never adopts, so invariant 12 stays untouched.
 */
export const REJECTABLE_EXCEPTIONS: readonly MandatoryException[] = MANDATORY_EXCEPTIONS.filter((e) => e !== "secret" && e !== "large-subtree");

const EXCEPTION_HOLD = new RegExp(`^exception:(?:${REJECTABLE_EXCEPTIONS.join("|")})$`);

/** The exception of a stored basis `exception:<e>` a person may reject as a whole, else `null`. */
export function rejectableException(basis: string): MandatoryException | null {
  return EXCEPTION_HOLD.test(basis) ? (basis.slice("exception:".length) as MandatoryException) : null;
}

/** At most this many characters of the person's reason for a bulk reject. */
export const BULK_REASON_MAX = 200;

/** `<id>@<version>`: the rule as the page showed it, so nothing that changed since is decided. */
export const VersionedRule = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]*@[1-9]\d{0,8}$/)
  .transform((ref) => {
    const at = ref.lastIndexOf("@");
    return { id: ref.slice(0, at), version: Number(ref.slice(at + 1)) };
  })
  .refine((r) => RULE_ID.test(r.id), "invalid rule id");

const Scope = z.string().min(1).max(64);
const Rules = z.array(VersionedRule).min(1).max(BULK_MAX_RULES);
const BulkReason = z
  .string()
  .trim()
  .min(1)
  // A form sends a line break as CRLF, while `maxlength` of its field counts it as one character.
  .refine((reason) => reason.replaceAll("\r\n", "\n").length <= BULK_REASON_MAX, { message: `reason must have at most ${String(BULK_REASON_MAX)} characters` })
  .refine(notAttest, { message: "reason must not start with attest:" })
  .refine(notDiscard, { message: "reason must not start with discard-policy:" });

const once = { check: (r: { rules: { id: string }[] }): boolean => new Set(r.rules.map((rule) => rule.id)).size === r.rules.length, message: "a rule is named twice" };

const BulkConfirm = z.object({ decision: z.literal("confirm"), scope: Scope, hold: z.string().regex(HOLD), rules: Rules }).strict();
const BulkReject = z
  .object({
    decision: z.literal("reject"),
    scope: Scope,
    /** The stored `classification.basis` of every named rule. */
    hold: z.string().regex(EXCEPTION_HOLD),
    reason: BulkReason,
    rules: Rules,
  })
  .strict();

/** Without `decision` the body is the confirm of D359, so a body sent before D392 keeps its meaning. */
const withConfirmDefault = (body: unknown): unknown =>
  typeof body === "object" && body !== null && !Array.isArray(body) && !("decision" in body) ? { ...body, decision: "confirm" } : body;

export const BulkDecisionRequest = z.preprocess(
  withConfirmDefault,
  z
    .discriminatedUnion("decision", [BulkConfirm, BulkReject])
    .refine((r) => r.rules.every((rule) => scopeOfRuleId(rule.id) === r.scope), { message: "every rule must belong to scope", path: ["rules"] })
    .refine(once.check, { message: once.message, path: ["rules"] }),
);
export type BulkDecisionRequest = z.infer<typeof BulkDecisionRequest>;

/** A refusal of `decide()` for one rule, or of the bulk check before it. */
export type BulkDecisionError = Omit<DecisionError, "code"> & { code: DecisionErrorCode | "mandatory-exception" | "hold-mismatch" | "commitment-due" | "not-auto-adopted" | "other-scope" };
export type BulkDecided = { ok: true; refs: string[]; status: "confirmed" | "rejected" } | { ok: false; error: BulkDecisionError };
export type ParsedBulk = { ok: true; request: BulkDecisionRequest } | { ok: false; error: BulkDecisionError };

/** Body checks in the order of a single decision (§6.4): a reject without a reason is `reason-missing`, then the schema. */
export function parseBulk(body: unknown): ParsedBulk {
  const record = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  if (record?.decision === "reject" && (typeof record.reason !== "string" || record.reason.trim().length === 0)) {
    return { ok: false, error: { status: 400, code: "reason-missing" } };
  }
  const parsed = BulkDecisionRequest.safeParse(body);
  if (!parsed.success) return { ok: false, error: { status: 400, code: "validation-failed", issues: parsed.error.issues } };
  return { ok: true, request: parsed.data };
}

interface Held {
  exceptions: string;
  basis: string;
  outcome: string;
}

/** Thrown inside the transaction so that one refused rule rolls back the rules decided before it. */
class Refused extends Error {
  constructor(readonly error: BulkDecisionError) {
    super(error.code);
  }
}

function refusal(db: Db, rule: { id: string; version: number }, request: BulkDecisionRequest): BulkDecisionError | null {
  const held = db.prepare("SELECT exceptions, basis, outcome FROM classification WHERE rule_id = ? AND version = ?").get(rule.id, rule.version) as Held | undefined;
  const current = ruleRef(rule.id, rule.version);
  if (request.decision === "confirm" && held !== undefined && (JSON.parse(held.exceptions) as unknown[]).length > 0) return { status: 409, code: "mandatory-exception", current };
  if (held?.outcome !== "review" || held.basis !== request.hold) return { status: 409, code: "hold-mismatch", current };
  if (request.decision === "reject" && hasDueDate(db, rule)) return { status: 409, code: "commitment-due", current };
  return null;
}

/** A commitment with a due date is never rejected as a group (P3): it would drop a debt someone owes. */
function hasDueDate(db: Db, rule: { id: string; version: number }): boolean {
  const row = db
    .prepare("SELECT 1 AS due FROM rule_version WHERE rule_id = ? AND version = ? AND kind = 'commitment' AND json_extract(details, '$.due') <> 'none'")
    .get(rule.id, rule.version) as { due: number } | undefined;
  return row !== undefined;
}

/** The reason stored with each decision: `bulk:<hold>` for a confirm, `bulk-reject:<e>: <the person's text>` for a reject. */
function storedReason(request: BulkDecisionRequest): string {
  return request.decision === "confirm" ? `bulk:${request.hold}` : `bulk-reject:${request.hold.slice("exception:".length)}: ${request.reason}`;
}

/**
 * Decides every named rule held for `hold`, each through `decide()` as a person's decision, or none:
 * confirms rules held for a hold of D359 (never one with a mandatory exception), or rejects rules whose
 * stored basis is `exception:<e>` (never a commitment with a due date). Another hold, a changed version
 * or any other refusal of one rule rolls the whole call back. The caller logs the access.
 */
export function bulkDecide(db: Db, request: BulkDecisionRequest, context: DecideContext): BulkDecided {
  const reason = storedReason(request);
  try {
    const refs = db.transaction((): string[] =>
      request.rules.map((rule) => {
        const refused = refusal(db, rule, request);
        if (refused !== null) throw new Refused(refused);
        const outcome = decide(db, rule.id, { decision: request.decision, version: rule.version, reason }, context);
        if (!outcome.ok) throw new Refused(outcome.error);
        return outcome.decided.ref;
      }),
    )();
    return { ok: true, refs, status: request.decision === "confirm" ? "confirmed" : "rejected" };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, error: error.error };
    throw error;
  }
}

// ---------------------------------------------------------------- bulk revoke (D478)

export const BulkRevokeRequest = z
  .object({ scope: Scope, reason: BulkReason, rules: Rules })
  .strict()
  .refine(once.check, { message: once.message, path: ["rules"] });
export type BulkRevokeRequest = z.infer<typeof BulkRevokeRequest>;

export type BulkRevoked = { ok: true; refs: string[] } | { ok: false; error: BulkDecisionError };
export type ParsedBulkRevoke = { ok: true; request: BulkRevokeRequest } | { ok: false; error: BulkDecisionError };

/** As `parseBulk`: a blank reason is `reason-missing` before the schema, like a single revoke (§6.4). */
export function parseBulkRevoke(body: unknown): ParsedBulkRevoke {
  const record = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  if (record !== null && (typeof record.reason !== "string" || record.reason.trim().length === 0)) {
    return { ok: false, error: { status: 400, code: "reason-missing" } };
  }
  const parsed = BulkRevokeRequest.safeParse(body);
  if (!parsed.success) return { ok: false, error: { status: 400, code: "validation-failed", issues: parsed.error.issues } };
  return { ok: true, request: parsed.data };
}

interface Standing {
  version: number;
  status: string;
  valid_from: string;
  origin: string | null;
}

/**
 * The rule as it stands, and the origin of its newest `confirm`/`review` decision. As for `rule_retract` (D85), an
 * adoption without a person ends with the first person's confirm or review; policy/retract.ts holds the same
 * question on its own, since AT2c names every importer of the policy and this file is none of them.
 */
function standing(db: Db, ruleId: string): Standing | undefined {
  return db
    .prepare(
      `SELECT c.version, c.status, c.valid_from,
              (SELECT origin FROM decision d WHERE d.rule_id = c.rule_id AND d.kind IN ('confirm', 'review') ORDER BY d.id DESC LIMIT 1) AS origin
         FROM current_version c WHERE c.rule_id = ?`,
    )
    .get(ruleId) as Standing | undefined;
}

/**
 * Revokes every named rule the policy adopted without a person, each through `decide()` exactly as the revoke
 * form of `/approval/auto` does, or none. A named version that is still current but no longer stands as the
 * policy adopted it (a person confirmed or reviewed it, or it went back to review) is `409 not-auto-adopted`;
 * a rule of another scope is `409 other-scope`, named in the message only, so nothing of that scope is read or
 * linked; every other refusal (`version-outdated`, `already-decided`, `redacted` …) is the one of `decide()`. Any
 * refusal rolls the whole call back. `valid_until` is the later of today in the zone and the rule's `valid_from`,
 * as on retract (D85). The caller logs the access.
 */
export function bulkRevoke(db: Db, request: BulkRevokeRequest, context: DecideContext): BulkRevoked {
  const foreign = request.rules.find((rule) => scopeOfRuleId(rule.id) !== request.scope);
  if (foreign !== undefined) {
    return { ok: false, error: { status: 409, code: "other-scope", message: `${ruleRef(foreign.id, foreign.version)} does not belong to the scope ${request.scope}` } };
  }
  const today = todayIn(context.structure.zone, context.now);
  try {
    const refs = db.transaction((): string[] =>
      request.rules.map((rule) => {
        const now = standing(db, rule.id);
        const named = now?.version === rule.version;
        if (now !== undefined && named && (now.status === "proposed" || (now.status === "confirmed" && now.origin !== "auto"))) {
          throw new Refused({ status: 409, code: "not-auto-adopted", current: ruleRef(rule.id, rule.version) });
        }
        const validUntil = now === undefined || today >= now.valid_from ? today : now.valid_from;
        const outcome = decide(db, rule.id, { decision: "revoke", version: rule.version, reason: request.reason, valid_until: validUntil }, context);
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
