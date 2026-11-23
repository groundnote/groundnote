import { trustGroundsOf, type ApprovalConfig } from "../../config/approval.js";
import type { QuoteSupportPort } from "../../contracts/ports.js";
import type { Db } from "../../db/connection.js";
import { ruleRef } from "../../domain/ids.js";
import { rationaleQuote, supportWindow, type BuiltWindow } from "../../domain/kinds/support-window.js";
import { quoteFromAttachment } from "../../domain/quote-check.js";
import { windowSendable } from "../../domain/redacted.js";
import {
  QUOTE_REJUDGE_FINAL,
  quoteSupportLifted,
  recordRejudge,
  recordRejudgeRun,
  REJUDGE_DAILY_LIMIT,
  rejudgedSince,
  type RejudgeHalt,
} from "../../domain/quote-rejudge.js";
import { latestSourceVersion } from "../../domain/source-read.js";
import type { ApprovalRejudgeAnswer } from "../../trust/rerun-schemas.js";
import { FOLLOWED, TRUST_RERUN_LIMIT } from "./trust-refresh.js";

/** The share of the grant `service:quote-support`'s monthly cap at which the rejudge halts: the rest is the live judge's. */
export const REJUDGE_BUDGET_SHARE = 0.5;

export interface RejudgeRequest {
  after: number;
  dryRun: boolean;
}

export interface RejudgeDeps {
  approval: ApprovalConfig | undefined;
  judge: QuoteSupportPort;
  supportOn: (scope: string) => boolean;
  /** What the grant `service:quote-support` spent of its monthly cap so far (booked usage), 0 to 1 and beyond. */
  budgetShare: () => number;
  /** Input tokens and nano-USD of one ask over a window and a statement (`supportAskCost`); null without stage c, which asks nothing. */
  askCost: ((window: string, statement: string) => { tokens: number; nanoUsd: number }) | null;
  /** The extraction's grant: only its proposals are asked again (S1); the live judge read the source for them. */
  extractionGrant: string;
  now: () => Date;
}

interface Candidate {
  rule_id: string;
  version: number;
  kind: string;
  statement: string;
  source_id: string;
  quote: string;
  details: string | null;
  seq: number;
}

const PROPOSER = "(SELECT v.changed_by FROM rule_version v WHERE v.rule_id = r.id AND v.version = 1)";

/**
 * The open proposals the rejudge may ask for (D470): those of `FOLLOWED` (open, never decided, not waiting, no
 * `supersedes`, not erased) that carry `quote-support` from a stored classification and have no final answer for their
 * current versions (S2: one draw per pair, only `failed` again).
 */
const HELD = `${FOLLOWED}
          AND EXISTS (SELECT 1 FROM classification k, json_each(k.exceptions) e WHERE k.rule_id = r.id AND e.value = 'quote-support')
          AND NOT ${QUOTE_REJUDGE_FINAL}`;

const CANDIDATE = "SELECT c.rule_id, c.version, c.kind, c.statement, c.source_id, c.quote, c.details, r.seq AS seq FROM rule r JOIN open_proposal c ON c.rule_id = r.id";

/**
 * The proposals of `HELD` that the extraction proposed, after `after` in `rule.seq`; one more than a page, so the caller
 * sees whether more remain. An agent's proposal is left out (S1): the live judge read the source where the agent could
 * (`can_read`), which is no longer stored, so the rejudge could only ask with less and lift a no that rests on context.
 */
function candidates(db: Db, after: number, extractionGrant: string): Candidate[] {
  return db.prepare(`${CANDIDATE} WHERE r.seq > ? AND ${HELD} AND ${PROPOSER} = ? ORDER BY r.seq LIMIT ?`).all(after, extractionGrant, TRUST_RERUN_LIMIT + 1) as Candidate[];
}

/** The candidate again, as it stands now: undefined once it left `HELD` or its version moved on (R1). */
function reread(db: Db, row: Candidate, extractionGrant: string): Candidate | undefined {
  return db.prepare(`${CANDIDATE} WHERE r.id = ? AND c.version = ? AND ${HELD} AND ${PROPOSER} = ?`).get(row.rule_id, row.version, extractionGrant) as Candidate | undefined;
}

/** Open proposals of `HELD` another grant proposed: never asked again, counted so the operator sees them (S1). */
function notExtraction(db: Db, extractionGrant: string): number {
  return db.prepare(`SELECT count(*) FROM rule r JOIN open_proposal c ON c.rule_id = r.id WHERE ${HELD} AND ${PROPOSER} IS NOT ?`).pluck().get(extractionGrant) as number;
}

/**
 * The window `settle` would build now for a proposal of the extraction (D467), which reads the stored source: an
 * attachment (D414), the own text alone in a scope with a ground, else the whole mail.
 */
function windowOf(db: Db, scope: string, row: Candidate, deps: RejudgeDeps): BuiltWindow {
  const rationale = rationaleQuote(row.kind, row.details === null ? null : JSON.parse(row.details));
  if (rationale !== null && quoteFromAttachment(db, row.source_id, rationale)) return { window: { from: "attachment" }, ownText: false };
  const ownTextOnly = trustGroundsOf(deps.approval, scope).length > 0;
  return supportWindow(db, { sourceId: row.source_id, quote: row.quote, canRead: true, ownTextOnly });
}

const utcDayStart = (now: Date): Date => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

/**
 * What holds every judge call back, in this order: the scope has proposals waiting for the live judge (it goes first),
 * the daily limit, half of the grant's monthly cap. Read before each call, so a proposal that starts waiting stops the page.
 */
function haltBefore(db: Db, deps: RejudgeDeps, judgedToday: number): RejudgeHalt | null {
  if (db.prepare("SELECT 1 FROM proposal_wait LIMIT 1").get() !== undefined) return "judge-pending";
  if (judgedToday >= REJUDGE_DAILY_LIMIT) return "daily-limit";
  if (deps.budgetShare() >= REJUDGE_BUDGET_SHARE) return "budget-half";
  return null;
}

function blank(db: Db, scope: string, deps: RejudgeDeps, request: RejudgeRequest): ApprovalRejudgeAnswer {
  return {
    scope,
    run: null,
    dry_run: request.dryRun,
    examined: 0,
    skipped_not_extraction: notExtraction(db, deps.extractionGrant),
    left_selection: 0,
    judged: 0,
    supported: [],
    held: {},
    windows: { context: 0, quote: 0, attachment: 0 },
    estimate: { calls: 0, input_tokens: 0, usd: 0 },
    judged_today: rejudgedSince(db, utcDayStart(deps.now())),
    daily_limit: REJUDGE_DAILY_LIMIT,
    budget_share: deps.budgetShare(),
    halted: null,
    skipped: 0,
    next_after: null,
  };
}

function countWindow(answer: ApprovalRejudgeAnswer, built: BuiltWindow): void {
  if (built.window.from === "attachment") answer.windows.attachment += 1;
  else if (built.window.from === "quote") answer.windows.quote += 1;
  else answer.windows.context += 1;
}

function addCost(answer: ApprovalRejudgeAnswer, deps: RejudgeDeps, window: string, statement: string): void {
  if (deps.askCost === null) return;
  const cost = deps.askCost(window, statement);
  answer.estimate.calls += 1;
  answer.estimate.input_tokens += cost.tokens;
  answer.estimate.usd = Math.round((answer.estimate.usd * 1e9 + cost.nanoUsd)) / 1e9;
}

function hold(answer: ApprovalRejudgeAnswer, reason: keyof ApprovalRejudgeAnswer["held"]): void {
  answer.held[reason] = (answer.held[reason] ?? 0) + 1;
}

/**
 * The approval rejudge (D470, #434 part B): for each open proposal of the extraction on the page that carries the kept
 * exception `quote-support` and has no final answer for its current versions, the quote-support judge is asked again with
 * the window of D467 at the source's current version, and its answer is kept per rule and source version
 * (`quote_rejudge`). A `supported` lifts the exception in every later classification (`withKeptExceptions`); the rejudge
 * itself adopts nothing and writes no trust ground. A quote from an attachment never goes to the judge (D414), an agent's
 * proposal is never asked (S1). The live judge goes first, a day holds at most `REJUDGE_DAILY_LIMIT` calls, and the run
 * halts at `REJUDGE_BUDGET_SHARE` of the grant's monthly cap; every halt is named in the answer and its run. A dry run
 * calls no judge and stores nothing: it counts the windows of the page and what their asks would cost.
 */
export async function rejudgeQuotes(db: Db, scope: string, deps: RejudgeDeps, request: RejudgeRequest): Promise<ApprovalRejudgeAnswer> {
  if (request.dryRun) return dryRun(db, scope, deps, request);
  const answer = blank(db, scope, deps, request);
  const rows = candidates(db, request.after, deps.extractionGrant);
  const page = rows.slice(0, TRUST_RERUN_LIMIT);
  let done = request.after;
  answer.halted = deps.supportOn(scope) ? null : "support-off";
  for (const row of answer.halted === null ? page : []) {
    const halted = await rejudgeOne(db, scope, deps, row, answer);
    if (halted !== null) {
      answer.halted = halted;
      break;
    }
    answer.examined += 1;
    done = row.seq;
  }
  answer.skipped = page.length - answer.examined;
  if (answer.halted !== null) answer.next_after = done > 0 ? done : null;
  else if (rows.length > TRUST_RERUN_LIMIT) answer.next_after = done;
  answer.run = recordRejudgeRun(db, { at: deps.now(), after: request.after, examined: answer.examined, judged: answer.judged, supported: answer.supported.length, halted: answer.halted });
  return answer;
}

/** One proposal; a halt reason when the page stops before it, else null once it is counted. */
async function rejudgeOne(db: Db, scope: string, deps: RejudgeDeps, listed: Candidate, answer: ApprovalRejudgeAnswer): Promise<RejudgeHalt | null> {
  // The page was read before the earlier calls' awaits: a person's decision, an erasure, a wait or a new version since
  // then takes the proposal out (R1). From here to `judge` nothing awaits, so statement and window are read as they stand;
  // inside it the port waits for a place and maybe for a retry, and asks `stillSendable` before each request (D471).
  const row = reread(db, listed, deps.extractionGrant);
  if (row === undefined) {
    answer.left_selection += 1;
    return null;
  }
  // Read with the window, which shows the latest version: the answer holds for that version only (§17.5, V7c).
  const judgedVersion = latestSourceVersion(db, row.source_id);
  const built = windowOf(db, scope, row, deps);
  if (built.window.from === "attachment") {
    countWindow(answer, built);
    hold(answer, "attachment");
    return null;
  }
  if (judgedVersion === undefined) {
    hold(answer, "version-changed");
    return null;
  }
  const halted = haltBefore(db, deps, answer.judged_today);
  if (halted !== null) return halted;
  const { window } = built;
  const verdict = await deps.judge.judge({ ...window, scope, statement: row.statement, stillSendable: () => windowSendable(db, row.rule_id, row.source_id) });
  if (verdict.support === "not-judged" && verdict.reason !== "failed") {
    // `budget`: stage c refused the call for a cap; `off`: the use went off meanwhile. Nothing was judged, the page stops here.
    if (verdict.reason === "budget") hold(answer, "budget");
    return verdict.reason === "budget" ? "budget" : "support-off";
  }
  countWindow(answer, built);
  addCost(answer, deps, window.window, row.statement);
  answer.judged += 1;
  answer.judged_today += 1;
  const at = deps.now();
  const kept = verdict.support === "not-judged" ? "failed" : verdict.support;
  recordRejudge(db, { ruleId: row.rule_id, ruleVersion: row.version, sourceVersion: judgedVersion, windowFrom: window.from, verdict: kept, at });
  if (kept !== "supported") hold(answer, kept);
  else if (quoteSupportLifted(db, row.rule_id)) answer.supported.push(ruleRef(row.rule_id, row.version));
  // A version that came in while the judge ran was not what it saw (V7c security review, S4).
  else hold(answer, "version-changed");
  return null;
}

/** Carries the answer of a dry run out of the transaction it rolls back. */
class DryRunDone extends Error {
  constructor(readonly answer: ApprovalRejudgeAnswer) {
    super("dry run");
  }
}

/**
 * The page as a real run would read it, without a judge call: the windows (whose build may store the readings of an old
 * source, rolled back here) and the cost of the asks the day still allows (R6). `halted` names what would stop a real run:
 * before its first call, or `daily-limit` where the page holds more asks than the day has left.
 */
function dryRun(db: Db, scope: string, deps: RejudgeDeps, request: RejudgeRequest): ApprovalRejudgeAnswer {
  try {
    db.transaction(() => {
      const answer = blank(db, scope, deps, request);
      const rows = candidates(db, request.after, deps.extractionGrant);
      const page = rows.slice(0, TRUST_RERUN_LIMIT);
      const room = Math.max(0, REJUDGE_DAILY_LIMIT - answer.judged_today);
      let capped = false;
      for (const row of page) {
        const built = windowOf(db, scope, row, deps);
        countWindow(answer, built);
        answer.examined += 1;
        if (built.window.from === "attachment") hold(answer, "attachment");
        else if (answer.estimate.calls >= room) capped = true;
        else addCost(answer, deps, built.window.window, row.statement);
      }
      answer.halted = deps.supportOn(scope) ? (haltBefore(db, deps, answer.judged_today) ?? (capped ? "daily-limit" : null)) : "support-off";
      if (rows.length > TRUST_RERUN_LIMIT) answer.next_after = page[page.length - 1]?.seq ?? null;
      throw new DryRunDone(answer);
    })();
  } catch (error) {
    if (error instanceof DryRunDone) return error.answer;
    throw error;
  }
  throw new Error("dry run ended without an answer");
}
