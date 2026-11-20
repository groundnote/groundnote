import type { Db } from "../db/connection.js";
import { ruleRef, sourceRef } from "../domain/ids.js";
import { approvalUrl } from "../domain/proposals.js";
import { checkQuote, normalizeQuote, type QuoteSource } from "../domain/quote-check.js";
import { tombstoneOf } from "../domain/redacted.js";
import { successorOf } from "../domain/replaced.js";
import { dayBoundsInZone, dayInZone } from "../domain/time.js";
import { basisOf, conflictsOf, exceptionsOf, needsApprovalPage, trustOf, type HeadStatus } from "../trust/level.js";
import type { Trust } from "../trust/schemas.js";
import { decide, type DecideContext, type DecisionErrorCode, type DecisionRequest } from "./decide.js";

/*
 * Attesting on use (architecture.md §17.6, E-008 V3b): a person grant with `decide` confirms one statement it needs,
 * outside the approval page. Checks 3–8 of the table run here; check 1 (the person grant) and check 2 (the person's own
 * answer) belong to the channel. The only writer of a reason starting `attest:`; it ends in `decide()` like the form.
 */

/** Attests of one grant per zone day in one scope file, MCP and CLI together (§17.6 check 8, §17.9 S5). */
export const ATTEST_DAY_LIMIT = 20;

/** How the person answered: the operator's terminal (V3b) or the MCP client's elicitation (V3c). */
export type AttestVia = "cli" | "mcp";

export interface AttestInput {
  ruleId: string;
  /** The version the person was shown (`@n`). */
  version: number;
  /** The quote as shown to the person. */
  quote: string;
  via: AttestVia;
}

export interface AttestContext extends DecideContext {
  /** `public_url`: a refusal that needs the page names it (`approval_url`). */
  publicUrl: string;
}

export type AttestErrorCode =
  | DecisionErrorCode
  | "already-confirmed"
  | "superseded"
  | "quote-mismatch"
  | "quote-not-found"
  | "mandatory-exception"
  | "conflict"
  | "attest-limit";

export interface AttestError {
  status: 400 | 404 | 409 | 422 | 429;
  code: AttestErrorCode;
  current?: string;
  approval_url?: string;
  retry_after_s?: number;
}

export interface Attested {
  /** The version the decision left current: a new one for `confirm`, the same for a `review` without change. */
  ref: string;
  trust: Trust;
  decided_at: string;
  /** The ask the decision closed, null when none was open. */
  ask_id: number | null;
  /** Every written or reviewed version (for the access log). */
  refs: string[];
  wroteVersions: boolean;
}

export type AttestResult = { ok: true; attested: Attested } | { ok: false; error: AttestError };

interface CurrentRow {
  version: number;
  status: HeadStatus | "rejected";
  source_id: string;
  quote: string;
  timestamp_s: number | null;
}

const refuse = (error: AttestError): AttestResult => ({ ok: false, error });

/**
 * Checks 3, 4 and 7: the current version, a status a person may still confirm, nothing redacted. The decision a person's
 * answer becomes: `confirm` for a proposal, `review` without change for a statement only the policy (or a ground of its
 * own) confirmed, as the page writes it. Replaced before the version, as the ask (`askable`): whichever version was
 * read, nothing of a replaced statement stands to be confirmed. Redaction comes before the quote: an erased text is
 * never compared.
 */
function decisionKind(db: Db, input: AttestInput, row: CurrentRow): AttestResult | "confirm" | "review" {
  const current = ruleRef(input.ruleId, row.version);
  if (row.status === "superseded") return refuse({ status: 409, code: "superseded", current });
  // A proposal replaced by its successor (D393, D410) left the queues: nothing of it stands to be confirmed.
  const successor = successorOf(db, input.ruleId);
  if (successor !== undefined) {
    return refuse({ status: 409, code: "superseded", current: successor.id === null || successor.version === null ? current : ruleRef(successor.id, successor.version) });
  }
  if (input.version !== row.version) return refuse({ status: 409, code: "version-outdated", current });
  let kind: "confirm" | "review" = "confirm";
  if (row.status === "confirmed") {
    const basis = basisOf(db, { rule_id: input.ruleId, version: row.version, status: row.status });
    // A version no decision led to (`basis` null) counts as confirmed without a person: `TRUST_LIMIT` holds it a hint (#404).
    if (basis === "person" || basis === "operator_on_use") return refuse({ status: 409, code: "already-confirmed", current });
    kind = "review";
  }
  if (tombstoneOf(db, ruleRef(input.ruleId)) !== undefined || tombstoneOf(db, sourceRef(row.source_id)) !== undefined) {
    return refuse({ status: 409, code: "redacted", current });
  }
  return kind;
}

/** Check 5: the quote shown is the stored one, and the current version of the source still holds it (as a proposal's check). */
function quoteRefusal(db: Db, input: AttestInput, row: CurrentRow): AttestError | undefined {
  const current = ruleRef(input.ruleId, row.version);
  if (normalizeQuote(input.quote) !== normalizeQuote(row.quote)) return { status: 409, code: "quote-mismatch", current };
  const kind = db.prepare("SELECT kind FROM current_source WHERE id = ?").pluck().get(row.source_id) as QuoteSource["kind"] | "manual" | undefined;
  // A manual source is the person's own text: there is nothing to look the quote up in (`quoteRefusal` of a proposal).
  if (kind === "manual") return undefined;
  let source: QuoteSource | undefined;
  if (kind === "jamie") source = row.timestamp_s === null ? undefined : { kind, id: row.source_id, quote: row.quote, timestamp_s: row.timestamp_s };
  else if (kind !== undefined) source = { kind, id: row.source_id, quote: row.quote };
  if (source === undefined || checkQuote(db, source) !== "found") return { status: 422, code: "quote-not-found", current };
  return undefined;
}

/** Check 6: what bulk confirm refuses needs the page with its full context: a held proposal or an open conflict. */
function pageRefusal(db: Db, input: AttestInput, context: AttestContext): AttestError | undefined {
  const approval_url = approvalUrl(context.publicUrl, input.ruleId);
  if (needsApprovalPage(db, input.ruleId, input.version)) return { status: 409, code: "mandatory-exception", approval_url };
  const conflicts = conflictsOf(db, input.ruleId, "all");
  if (conflicts.refs.length > 0 || conflicts.more) return { status: 409, code: "conflict", approval_url };
  return undefined;
}

/**
 * Check 8: the grant's attests of the zone day in this scope file, read from the decisions they wrote. Only `confirm` and
 * `review` are attests; any other kind with such a reason never fills the limit.
 */
function limitRefusal(db: Db, context: AttestContext): AttestError | undefined {
  const zone = context.structure.zone;
  const { start, end } = dayBoundsInZone(dayInZone(context.now, zone), zone);
  const today = db
    .prepare(
      "SELECT count(*) FROM decision WHERE decided_by = ? AND kind IN ('confirm', 'review') AND reason GLOB 'attest:*' AND decided_at >= ? AND decided_at < ?",
    )
    .pluck()
    .get(context.grantId, start.toISOString(), end.toISOString()) as number;
  if (today < ATTEST_DAY_LIMIT) return undefined;
  return { status: 429, code: "attest-limit", retry_after_s: Math.ceil((end.getTime() - context.now.getTime()) / 1000) };
}

/**
 * Checks 3–8 of §17.6 in order, the first refusal wins and nothing is written; then `decide()` as the person's `confirm`
 * or `review` with the reason `attest:<via>` (plus `:ask-<id>` when an ask was open, which `decide()` closes). One
 * transaction; the caller writes its `search_log` row inside an enclosing one.
 */
export function attest(db: Db, input: AttestInput, context: AttestContext): AttestResult {
  return db.transaction((): AttestResult => {
    const row = db
      .prepare("SELECT version, status, source_id, quote, timestamp_s FROM current_version WHERE rule_id = ?")
      .get(input.ruleId) as CurrentRow | undefined;
    // Invariant 8: an unknown and a rejected rule give the same answer.
    if (row === undefined || row.status === "rejected") return refuse({ status: 404, code: "not-found" });
    const kind = decisionKind(db, input, row);
    if (typeof kind !== "string") return kind;
    const refusal = quoteRefusal(db, input, row) ?? pageRefusal(db, input, context) ?? limitRefusal(db, context);
    if (refusal !== undefined) return refuse(refusal);

    const askId = db.prepare("SELECT id FROM trust_ask WHERE rule_id = ? AND closed_at IS NULL").pluck().get(input.ruleId) as number | undefined;
    const reason = `attest:${input.via}${askId === undefined ? "" : `:ask-${String(askId)}`}`;
    const request: DecisionRequest = kind === "confirm" ? { decision: "confirm", version: input.version, reason } : { decision: "review", version: input.version, reason };
    const decided = decide(db, input.ruleId, request, context);
    if (!decided.ok) return refuse(decided.error);

    const head = db.prepare("SELECT version, status FROM current_version WHERE rule_id = ?").get(input.ruleId) as { version: number; status: HeadStatus };
    const basis = basisOf(db, { rule_id: input.ruleId, version: head.version, status: head.status });
    const trust = trustOf(head.status, basis, conflictsOf(db, input.ruleId, "default"), exceptionsOf(db, { rule_id: input.ruleId, ...head }));
    return {
      ok: true,
      attested: { ref: decided.decided.ref, trust, decided_at: context.now.toISOString(), ask_id: askId ?? null, refs: decided.decided.refs, wroteVersions: decided.decided.wroteVersions },
    };
  })();
}
