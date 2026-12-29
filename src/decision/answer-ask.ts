import type { Db } from "../db/connection.js";
import { ruleRef } from "../domain/ids.js";
import { approvalUrl } from "../domain/proposals.js";
import { answerabilityOf, type AnswerReading } from "../trust/answerable.js";
import type { AskOutcome } from "../trust/asks.js";
import { basisOf } from "../trust/level.js";
import { undecidableOf } from "../trust/undecidable.js";
import { ANSWER_REASON, decide, revokedFrom, type DecideContext, type DecisionError, type DecisionErrorCode, type DecisionRequest } from "./decide.js";

/*
 * A person's yes or no to one open ask, given in a front end that vouches for them (architecture.md §17.6a). Who the person
 * is and what they may do is settled before (`delegateGate`, `checkAccess`). The only writer of a reason starting
 * `answer:`; it ends in `decide()` like the form.
 */

export interface AnswerInput {
  askId: number;
  ruleId: string;
  /** The version the person was shown (`@n`). */
  version: number;
  answer: "yes" | "no";
}

export interface AnswerContext extends DecideContext {
  /** `public_url`: a refusal that needs the page names it (`approval_url`). */
  publicUrl: string;
  /** What the list read by as well (`frontEndReading`), made inside the caller's transaction. */
  reading: AnswerReading;
}

export interface AnswerError {
  status: DecisionError["status"];
  code: DecisionErrorCode | "ask-closed" | "superseded" | "approval-page-only";
  current?: string;
  /** How the ask was closed, only with `ask-closed`. */
  outcome?: AskOutcome;
  approval_url?: string;
}

export interface Answered {
  outcome: "confirmed" | "rejected";
  /** Every written or reviewed version (for the access log). */
  refs: string[];
  wroteVersions: boolean;
}

export type AnswerResult = { ok: true; answered: Answered } | { ok: false; error: AnswerError };

interface Head {
  version: number;
  status: "proposed" | "confirmed" | "superseded" | "rejected";
  valid_from: string;
}

const refuse = (error: AnswerError): AnswerResult => ({ ok: false, error });

/** The decision an answer is (§17.6a): on a proposal the page's confirm or reject, on an adoption its review or revoke. */
function decisionOf(input: AnswerInput, head: Head, context: AnswerContext): DecisionRequest {
  const { version } = input;
  const reason = `${ANSWER_REASON}ask-${String(input.askId)}:${input.answer}`;
  const adopted = head.status === "confirmed";
  if (input.answer === "yes") return { decision: adopted ? "review" : "confirm", version, reason };
  if (!adopted) return { decision: "reject", version, reason };
  return { decision: "revoke", version, reason, valid_until: revokedFrom(head.valid_from, context) };
}

/**
 * Answers the ask, or refuses with nothing written; the first refusal wins. The ask comes before its statement, so of two
 * answers to one ask the second always hears `ask-closed`. What `decide()` itself refuses (a rejected or a replaced
 * statement) passes through as it says it. One transaction; the caller writes its `search_log` row inside an enclosing one,
 * which takes the write lock first (`immediate`).
 */
export function answerAsk(db: Db, input: AnswerInput, context: AnswerContext): AnswerResult {
  return db.transaction((): AnswerResult => {
    const ask = db.prepare("SELECT rule_id, outcome FROM trust_ask WHERE id = ?").get(input.askId) as { rule_id: string; outcome: AskOutcome | null } | undefined;
    if (ask?.rule_id !== input.ruleId) return refuse({ status: 404, code: "not-found" });
    if (ask.outcome !== null) return refuse({ status: 409, code: "ask-closed", outcome: ask.outcome });

    const head = db.prepare("SELECT version, status, valid_from FROM current_version WHERE rule_id = ?").get(input.ruleId) as Head;
    const current = ruleRef(input.ruleId, head.version);
    const undecidable = undecidableOf(db, input.ruleId);
    if (undecidable?.cause === "redacted") return refuse({ status: 409, code: "redacted" });
    if (undecidable?.cause === "superseded") return refuse({ status: 409, code: "superseded", current });
    if (undecidable === null) {
      if (input.version !== head.version) return refuse({ status: 409, code: "version-outdated", current });
      const basis = basisOf(db, { rule_id: input.ruleId, version: head.version, status: head.status });
      if (basis === "person" || basis === "operator_on_use") return refuse({ status: 409, code: "already-decided", current });
      if (!answerabilityOf(db, input.ruleId, head.version, context.reading).answerable) {
        return refuse({ status: 409, code: "approval-page-only", approval_url: approvalUrl(context.publicUrl, input.ruleId) });
      }
    }

    const decided = decide(db, input.ruleId, decisionOf(input, head, context), context);
    if (!decided.ok) {
      const { status, code, current: ref } = decided.error;
      return refuse({ status, code, ...(ref === undefined ? {} : { current: ref }) });
    }
    return { ok: true, answered: { outcome: input.answer === "yes" ? "confirmed" : "rejected", refs: decided.decided.refs, wroteVersions: decided.decided.wroteVersions } };
  })();
}
