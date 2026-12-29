import { z } from "zod";
import type { Db } from "../../db/connection.js";
import { reindexRule } from "../../db/fts.js";
import { ruleRef } from "../../domain/ids.js";
import { tombstoneOf } from "../../domain/redacted.js";
import { Day } from "../../domain/schemas.js";
import { todayIn } from "../../domain/time.js";
import type { LexicalOptions } from "../../search/lexical/options.js";
import { findSecrets } from "../../security/secrets.js";

/** Body of `POST /v1/rules/:id/retract` (docs/approval-modes.md §8). */
export const RetractRequest = z
  .object({
    version: z.number().int().positive(),
    // As `notAttest`, `notAnswer` and `notDiscard` of decide.ts (AT1b keeps policy/** away from it): only `attest()` writes
    // a reason `attest:` (§17.6), only `answerAsk()` one `answer:` (§17.6a), only the discard policy its reserved reason (D465, #432 R9), which the trigger would refuse.
    reason: z
      .string()
      .min(1)
      .max(1000)
      .refine((reason) => !reason.startsWith("attest:"), { error: "reason must not start with attest:" })
      .refine((reason) => !reason.trimStart().startsWith("answer:"), { error: "reason must not start with answer:" })
      .refine((reason) => !reason.trimStart().startsWith("discard-policy:"), { error: "reason must not start with discard-policy:" }),
  })
  .strict();
export type RetractRequest = z.infer<typeof RetractRequest>;

export const Retracted = z.object({ ref: z.string(), status: z.literal("superseded"), valid_until: Day });
export type Retracted = z.infer<typeof Retracted>;

export type RetractErrorCode =
  | "redacted"
  | "reason-missing"
  | "validation-failed"
  | "secret-detected"
  | "not-found"
  | "already-decided"
  | "version-outdated"
  | "not-auto-adopted";

export interface RetractError {
  status: 400 | 404 | 409 | 422;
  code: RetractErrorCode;
  /** `rule/<id>@<n>` for every 409. */
  current?: string;
  /** Server text: what the caller can do instead. */
  remedy?: string;
  issues?: readonly unknown[];
  /** Fixed server text of `secret-detected`: no pattern id, no part of the value. */
  message?: string;
}

export const NOT_AUTO_ADOPTED_REMEDY =
  "A person confirmed or reviewed this rule; only a person can revoke it on the approval page.";

/** The body text of `422 secret-detected` on retract (§8). */
export const RETRACT_SECRET_MESSAGE = "The reason contains credentials; nothing was stored.";

export type ParsedRetract = { ok: true; request: RetractRequest } | { ok: false; error: RetractError };

/** §8 in contract order: a blank `reason` is `reason-missing` before the schema check. */
export function parseRetract(body: unknown): ParsedRetract {
  if (typeof body === "object" && body !== null && !Array.isArray(body)) {
    const reason = (body as Record<string, unknown>).reason;
    if (typeof reason !== "string" || reason.trim().length === 0) {
      return { ok: false, error: { status: 400, code: "reason-missing" } };
    }
  }
  const parsed = RetractRequest.safeParse(body);
  if (!parsed.success) return { ok: false, error: { status: 400, code: "validation-failed", issues: parsed.error.issues } };
  return { ok: true, request: parsed.data };
}

export interface RetractContext {
  /** Grant id of the caller (`person:<n>` or `service:<n>`). */
  grantId: string;
  /** E-mail of a person grant; null for a service grant. */
  identity: string | null;
  now: Date;
  zone: string;
  lexical: LexicalOptions;
}

export type RetractResult = { ok: true; retracted: Retracted } | { ok: false; error: RetractError };

interface CurrentRow {
  rule_id: string;
  version: number;
  status: "proposed" | "confirmed" | "superseded" | "rejected";
  valid_from: string;
}

function conflict(code: RetractErrorCode, row: CurrentRow, remedy?: string): RetractResult {
  return { ok: false, error: { status: 409, code, current: ruleRef(row.rule_id, row.version), ...(remedy === undefined ? {} : { remedy }) } };
}

/** Whether the newest `confirm`/`review` decision of the rule is the policy's (D85). */
function autoAdopted(db: Db, ruleId: string): boolean {
  const newest = db
    .prepare("SELECT origin FROM decision WHERE rule_id = ? AND kind IN ('confirm', 'review') ORDER BY id DESC LIMIT 1")
    .get(ruleId) as { origin: string } | undefined;
  return newest?.origin === "auto";
}

/**
 * §8: retracts a rule the policy adopted, while no person confirmed or reviewed it since. A reason
 * the §5.2 secret scan hits is `422 secret-detected` before anything is read or written. One
 * transaction: version n+1 `superseded` with `valid_until = max(today, valid_from)`, decision
 * `retract` with the caller's grant, FTS. Callers log the access inside an enclosing transaction.
 */
export function retract(db: Db, ruleId: string, request: RetractRequest, context: RetractContext): RetractResult {
  if (findSecrets([request.reason]).length > 0) {
    return { ok: false, error: { status: 422, code: "secret-detected", message: RETRACT_SECRET_MESSAGE } };
  }
  return db.transaction((): RetractResult => {
    const row = db
      .prepare("SELECT rule_id, version, status, valid_from FROM current_version WHERE rule_id = ?")
      .get(ruleId) as CurrentRow | undefined;
    if (row === undefined || row.status === "rejected") return { ok: false, error: { status: 404, code: "not-found" } };
    if (tombstoneOf(db, ruleRef(ruleId)) !== undefined) return { ok: false, error: { status: 409, code: "redacted" } };
    if (row.status === "superseded") return conflict("already-decided", row);
    if (request.version !== row.version) return conflict("version-outdated", row);
    if (row.status === "proposed" || !autoAdopted(db, ruleId)) return conflict("not-auto-adopted", row, NOT_AUTO_ADOPTED_REMEDY);

    const today = todayIn(context.zone, context.now);
    const validUntil = today < row.valid_from ? row.valid_from : today;
    const next = row.version + 1;
    const at = context.now.toISOString();
    db.prepare(
      `INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link,
         said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason,
         changed_by, changed_at, details, reading)
       SELECT rule_id, ?, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations,
         keywords, valid_from, ?, expires_on, supersedes, NULL, 'superseded', ?, ?, ?, details, reading
       FROM rule_version WHERE rule_id = ? AND version = ?`,
    ).run(next, validUntil, request.reason, context.grantId, at, ruleId, row.version);
    db.prepare(
      `INSERT INTO decision (rule_id, version, kind, origin, decided_by, decided_by_identity, decided_at, reason, new_version)
       VALUES (?, ?, 'retract', 'grant', ?, ?, ?, ?, ?)`,
    ).run(ruleId, row.version, context.grantId, context.identity, at, request.reason, next);
    reindexRule(db, ruleId, context.lexical);
    return { ok: true, retracted: { ref: ruleRef(ruleId, next), status: "superseded", valid_until: validUntil } };
  })();
}
