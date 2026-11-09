import { DETAILS, HandoffMark, type CommitmentDetails, type EntryRef, type QuestionDetails } from "../../contracts/kinds.js";
import type { EntryStatePort, StateCause, StateResult } from "../../contracts/ports.js";
import type { Db } from "../../db/connection.js";
import { writeEntryState } from "../../decision/decide.js";
import type { LexicalOptions } from "../../search/lexical/options.js";
import { parseRuleRef, ruleRef } from "../ids.js";
import { ensureReadings, sourceQuoteSearch } from "../quote-check.js";
import { tombstoneOf } from "../redacted.js";
import { Instant } from "../schemas.js";
import { latestSourceVersion } from "../source-read.js";

/**
 * `EntryStatePort` (docs/memory.md §3): `state` of a commitment or question changes only on the decision
 * path and only from a proven cause, `handoff` only from the handoff path. Every change is a new version
 * written by `writeEntryState`; the result names the ref the caller gave, since a ref names the entry here.
 */

export interface EntryStateDeps {
  /** The scope file; the port never opens a scope the caller does not name. */
  open(scope: string): Db;
  now(): Date;
  lexical: LexicalOptions;
}

type StatefulKind = "commitment" | "question";
type Next<D> = { details: D; reason: string } | { refused: string };

interface CurrentRow {
  kind: string;
  status: string;
  details: string | null;
  max_version: number;
}

const refused = (code: string): StateResult => ({ outcome: "refused", code });

function describeCause(cause: StateCause): string {
  if (cause.by === "source") return `source ${cause.ref}`;
  if (cause.by === "event") return `event ${cause.system} ${cause.external_ref} at ${cause.at}`;
  return `person ${cause.grant}`;
}

function changedByOf(cause: StateCause): string {
  if (cause.by === "source") return cause.ref;
  if (cause.by === "event") return `event:${cause.system}`;
  return cause.grant;
}

/** The handoff a commitment carries in any of its versions: its key never changes with the wording. */
function handoffOf(db: Db, ruleId: string): CommitmentDetails["handoff"] {
  const column = db
    .prepare("SELECT json_extract(details, '$.handoff') FROM rule_version WHERE rule_id = ? AND json_extract(details, '$.handoff') IS NOT NULL ORDER BY version DESC LIMIT 1")
    .pluck()
    .get(ruleId) as string | undefined;
  if (column === undefined) return null;
  const parsed = HandoffMark.safeParse(JSON.parse(column));
  return parsed.success ? parsed.data : null;
}

export class KindsEntryStatePort implements EntryStatePort {
  constructor(private readonly deps: EntryStateDeps) {}

  setCommitmentState(scope: string, commitment: EntryRef, state: "open" | "done" | "dropped", cause: StateCause): Promise<StateResult> {
    return this.change(scope, commitment, "commitment", cause, changedByOf(cause), (details: CommitmentDetails) => ({
      details: { ...details, state },
      reason: `state ${state}; cause ${describeCause(cause)}`,
    }));
  }

  setQuestionState(scope: string, question: EntryRef, state: "open" | "dropped", cause: StateCause): Promise<StateResult> {
    return this.change(scope, question, "question", cause, changedByOf(cause), (details: QuestionDetails) => ({
      details: { ...details, state, answered_by: null },
      reason: `state ${state}; cause ${describeCause(cause)}`,
    }));
  }

  answerQuestion(scope: string, question: EntryRef, answeredBy: EntryRef, cause: StateCause): Promise<StateResult> {
    return this.change(scope, question, "question", cause, changedByOf(cause), (details: QuestionDetails, db: Db, ruleId: string) => {
      const answer = parseRuleRef(answeredBy);
      if (answer?.scope !== scope || answer.id === ruleId) return { refused: "answer-unknown" };
      if (tombstoneOf(db, ruleRef(answer.id)) !== undefined) return { refused: "answer-redacted" };
      const status = db.prepare("SELECT status FROM current_version WHERE rule_id = ?").pluck().get(answer.id) as string | undefined;
      if (status === undefined) return { refused: "answer-unknown" };
      if (status !== "confirmed") return { refused: "answer-not-confirmed" };
      return { details: { ...details, state: "answered", answered_by: answeredBy }, reason: `state answered by ${answeredBy}; cause ${describeCause(cause)}` };
    });
  }

  markHandedOff(scope: string, commitment: EntryRef, mark: { system: string; ref: string }): Promise<StateResult> {
    const parsedMark = HandoffMark.safeParse(mark);
    if (!parsedMark.success) return Promise.resolve(refused("mark-invalid"));
    return this.change(scope, commitment, "commitment", null, `handoff:${mark.system}`, (details: CommitmentDetails, db: Db, ruleId: string) => {
      const existing = handoffOf(db, ruleId);
      if (existing === null && details.state !== "open") return { refused: "not-open" };
      if (existing !== null) {
        // A second report of the same task is a retry; another task for the same commitment is a second handoff.
        return existing.system === mark.system && existing.ref === mark.ref ? { details, reason: "" } : { refused: "already-handed-off" };
      }
      return { details: { ...details, handoff: parsedMark.data }, reason: `handed off to ${mark.system}` };
    });
  }

  private proven(db: Db, ruleId: string, kind: StatefulKind, cause: StateCause): string | null {
    if (cause.by === "source") {
      if (cause.quote.trim().length === 0) return "cause-unproven";
      if (!cause.ref.startsWith("source/")) return "source-unknown";
      const id = cause.ref.slice("source/".length);
      const source = db.prepare("SELECT kind FROM source WHERE id = ?").get(id) as { kind: string } | undefined;
      if (source === undefined) return "source-unknown";
      if (tombstoneOf(db, cause.ref) !== undefined) return "source-redacted";
      // A proven occasion is a quote the stored source holds (§3), checked as intake checks a proposal's quote.
      const version = latestSourceVersion(db, id);
      if (version === undefined) return "source-unknown";
      ensureReadings(db, id);
      return sourceQuoteSearch(db, id, version, source.kind)(cause.quote) ? null : "cause-unproven";
    }
    if (cause.by === "event") {
      if (kind !== "commitment" || !Instant.safeParse(cause.at).success) return "cause-unproven";
      const handoff = handoffOf(db, ruleId);
      if (handoff === null) return "not-handed-off";
      // Only the task the commitment went to speaks for it.
      return handoff.system === cause.system && handoff.ref === cause.external_ref ? null : "event-foreign";
    }
    return cause.grant.trim().length === 0 ? "cause-unproven" : null;
  }

  private change<K extends StatefulKind>(
    scope: string,
    ref: EntryRef,
    kind: K,
    cause: StateCause | null,
    changedBy: string,
    next: (details: K extends "commitment" ? CommitmentDetails : QuestionDetails, db: Db, ruleId: string) => Next<K extends "commitment" ? CommitmentDetails : QuestionDetails>,
  ): Promise<StateResult> {
    const parsed = parseRuleRef(ref);
    if (parsed?.scope !== scope) return Promise.resolve(refused("not-found"));
    const db = this.deps.open(scope);
    const result = db.transaction((): StateResult => {
      const row = db
        .prepare("SELECT c.kind, c.status, c.details, (SELECT max(version) FROM rule_version WHERE rule_id = c.rule_id) AS max_version FROM current_version c WHERE c.rule_id = ?")
        .get(parsed.id) as CurrentRow | undefined;
      if (row === undefined || (parsed.version !== null && parsed.version > row.max_version)) return refused("not-found");
      if (tombstoneOf(db, ruleRef(parsed.id)) !== undefined) return refused("redacted");
      if (row.kind !== kind) return refused("wrong-kind");
      if (row.status !== "confirmed") return refused("not-confirmed");
      if (cause !== null) {
        const unproven = this.proven(db, parsed.id, kind, cause);
        if (unproven !== null) return refused(unproven);
      }
      const stored = DETAILS[kind].safeParse(row.details === null ? null : JSON.parse(row.details));
      if (!stored.success) return refused("details-invalid");
      const outcome = next(stored.data as K extends "commitment" ? CommitmentDetails : QuestionDetails, db, parsed.id);
      if ("refused" in outcome) return refused(outcome.refused);
      const details = DETAILS[kind].parse(outcome.details);
      if (JSON.stringify(details) === JSON.stringify(stored.data)) return { outcome: "unchanged", ref };
      const written = writeEntryState(
        db,
        parsed.id,
        { details: JSON.stringify(details), reason: outcome.reason, changedBy },
        { now: this.deps.now(), lexical: this.deps.lexical },
      );
      return written.ok ? { outcome: "changed", ref } : refused(written.code);
    })();
    return Promise.resolve(result);
  }
}
