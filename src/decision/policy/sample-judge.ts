import { createHash } from "node:crypto";
import { SAMPLE_JUDGE_STALE_DAYS, type SampleJudgeStatus, type SampleJudgementAnswer, type SampleJudgementError, type SampleJudgementRequest, type SamplePendingAnswer, type SamplePendingItem, type SamplePendingRequest } from "../../contracts/sample-judge.js";
import type { Db } from "../../db/connection.js";
import { unwrapAnswer } from "../../extraction/prompt.js";
import { locateEvidence, type EvidencePosition } from "../../domain/evidence.js";
import { supportWindow } from "../../domain/kinds/support-window.js";
import { targetsSendable } from "../../domain/redacted.js";
import { latestSourceVersion, readSourceVersion } from "../../domain/source-read.js";
import { MS_PER_DAY, SAMPLE_BRAKE, sampleVerdictOf } from "../../trust/sample.js";
import { SampleJudgeAnswer, type SampleJudgeHalt, type SampleJudgeReason, type SampleJudgeSkip, type SampleJudgeVerdict } from "../../trust/sample-judge-schemas.js";
import { evidenceAsShown, renderSampleJudgePrompt, SAMPLE_JUDGE_PROMPT_VERSION, sampleJudgeAnswerSchema } from "./sample-judge-prompt.js";
import { findSecrets } from "../../security/secrets.js";

/*
 * The sample judge (D479, measure only), judged from outside (D490): a runner fetches the open items of the weekly sample
 * (D458) with a prompt this module renders, asks a model without tools and delivers one raw answer per item; the class is
 * right, wrong, advert or worthless, each with a fixed reason. The single writer of `auto_sample_judgement` (scope 0070,
 * 0071). It writes no decision, no release of the brake and no retract, and `brakeOf` reads nothing of it: a source that
 * pushes the judge can move a measured value, never an adoption.
 */

/** Judgements per scope and UTC day: a week's sample is at most 50 items (`auto_sample.size`), so a day holds two weeks. */
export const SAMPLE_JUDGE_DAILY_LIMIT = 100;

/** Items one fetch reads at most: four weeks of the largest sample. */
export const SAMPLE_JUDGE_PAGE = 200;

/**
 * Failed judgements an item may get: in all where the judge answered and its answer could not be used, per UTC day where
 * no answer came, so an outage does not use an item up.
 */
export const SAMPLE_JUDGE_ATTEMPTS = 3;

export interface SampleJudgeDeps {
  /** Whether the operator lets this scope's sample go to the model; read on every fetch and every delivery. */
  enabled: (scope: string) => boolean;
  /** `approval.auto_sample.judge.model`, named to the runner; null without the block, where `enabled` says no. */
  model: string | null;
  /** `access.agent_emails`: such an e-mail's decision is no person's verdict, as for the brake (D431). */
  agentEmails: ReadonlySet<string>;
  now: () => Date;
}

interface Item {
  sample_id: number;
  rule_id: string;
  version: number;
  decision_id: number;
  drawn_at: string;
  kind: string;
  statement: string;
  quote: string | null;
  source_id: string | null;
}

const failedCount = (where: string): string => `(SELECT count(*) FROM auto_sample_judgement f WHERE f.sample_id = i.sample_id AND f.rule_id = i.rule_id AND f.verdict = 'failed' AND ${where})`;
const ANSWERED_FAILURES = failedCount("f.reason <> 'judge-failed'");
const OUTAGES_TODAY = failedCount("f.reason = 'judge-failed' AND f.judged_at >= @today");

/** An item without a final judgement; only a `failed` is asked again, within its attempts. */
const UNJUDGED = `SELECT i.sample_id, i.rule_id, i.version, i.decision_id, s.drawn_at, v.kind, v.statement, v.quote, v.source_id
  FROM auto_sample_item i JOIN auto_sample s ON s.id = i.sample_id JOIN rule_version v ON v.rule_id = i.rule_id AND v.version = i.version
  WHERE NOT EXISTS (SELECT 1 FROM auto_sample_judgement j WHERE j.sample_id = i.sample_id AND j.rule_id = i.rule_id AND j.verdict <> 'failed')`;
const OPEN = `${UNJUDGED} AND ${ANSWERED_FAILURES} < ${String(SAMPLE_JUDGE_ATTEMPTS)} AND ${OUTAGES_TODAY} < ${String(SAMPLE_JUDGE_ATTEMPTS)}`;

const windowStart = (now: Date): string => new Date(now.getTime() - SAMPLE_BRAKE.window_days * MS_PER_DAY).toISOString();

/** The open items, without those `run` delivered already: a run judges an item once, so a failed one does not come back to it at the head of every fetch. */
function candidates(db: Db, now: Date, run: string | null): Item[] {
  return db
    .prepare(
      `${OPEN} AND s.drawn_at >= @since AND NOT EXISTS (SELECT 1 FROM auto_sample_judgement r WHERE r.run = @run AND r.sample_id = i.sample_id AND r.rule_id = i.rule_id) ORDER BY s.id DESC, i.rule_id LIMIT @limit`,
    )
    .all({ today: utcDayStart(now).toISOString(), since: windowStart(now), run, limit: SAMPLE_JUDGE_PAGE }) as Item[];
}

/** The item as it stands now: undefined once it has a final judgement, used up its attempts or left the 28 days. */
function openItem(db: Db, key: { sample_id: number; rule_id: string }, now: Date): Item | undefined {
  return db
    .prepare(`${OPEN} AND s.drawn_at >= @since AND i.sample_id = @sample AND i.rule_id = @rule`)
    .get({ today: utcDayStart(now).toISOString(), since: windowStart(now), sample: key.sample_id, rule: key.rule_id }) as Item | undefined;
}

function exhausted(db: Db, now: Date): number {
  return db.prepare(`SELECT count(*) FROM (${UNJUDGED} AND ${ANSWERED_FAILURES} >= ${String(SAMPLE_JUDGE_ATTEMPTS)} AND s.drawn_at >= ?)`).pluck().get(windowStart(now)) as number;
}

const targetsOf = (item: Item): string[] => [`rule/${item.rule_id}`, ...(item.source_id === null ? [] : [`source/${item.source_id}`])];

const utcDayStart = (now: Date): Date => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

function judgedSince(db: Db, since: Date): number {
  return db.prepare("SELECT count(*) FROM auto_sample_judgement WHERE judged_at >= ?").pluck().get(since.toISOString()) as number;
}

type Prepared = { ok: true; window: string; sourceId: string; sourceVersion: number } | { ok: false; skip: SampleJudgeSkip };

/**
 * The window of the item's stored source at its latest version, built by code from the source alone, or why it is not
 * sent: an erased rule or source, an item the sample withdrew, a statement the current patterns find a secret in, a quote
 * from an attachment (D414), or no source text to show (a manual source, the quote alone, a window cut for a secret). Withdrawn is read as the brake reads it: an item a
 * person judged, right or wrong, stays in, though a revoke changed the rule. Leaving out the wrong ones alone would skew
 * the measure towards right, and there would be nothing to calibrate the judge against.
 */
function prepare(db: Db, item: Item, agentEmails: ReadonlySet<string>): Prepared {
  if (!targetsSendable(db, targetsOf(item))) return { ok: false, skip: "erased" };
  if (sampleVerdictOf(db, item, agentEmails) === "withdrawn") return { ok: false, skip: "withdrawn" };
  if (findSecrets([item.statement]).length > 0) return { ok: false, skip: "secret" };
  if (item.source_id === null || item.quote === null) return { ok: false, skip: "no-window" };
  const sourceVersion = latestSourceVersion(db, item.source_id);
  const built = supportWindow(db, { sourceId: item.source_id, quote: item.quote, canRead: true, ownTextOnly: false }).window;
  if (built.from === "attachment") return { ok: false, skip: "attachment" };
  if (built.from === "quote" || sourceVersion === undefined) return { ok: false, skip: "no-window" };
  return { ok: true, window: built.window, sourceId: item.source_id, sourceVersion };
}

interface Judgement {
  verdict: SampleJudgeVerdict;
  reason: SampleJudgeReason;
  position: EvidencePosition | null;
}

/** The judge's answer as it is stored: its class and reason, the evidence as a checked position, or `failed`. */
function judgementOf(db: Db, prepared: Extract<Prepared, { ok: true }>, raw: unknown): Judgement {
  const parsed = SampleJudgeAnswer.safeParse(unwrapAnswer(raw));
  if (!parsed.success) return { verdict: "failed", reason: "answer-invalid", position: null };
  const answer = parsed.data;
  if (!("evidence" in answer)) return { verdict: answer.verdict, reason: answer.reason, position: null };
  const source = readSourceVersion(db, prepared.sourceId, prepared.sourceVersion);
  const position = source === undefined ? null : locateEvidence(source, prepared.window, evidenceAsShown(answer.evidence));
  return position === null ? { verdict: "failed", reason: "evidence-unchecked", position: null } : { verdict: answer.verdict, reason: answer.reason, position };
}

function record(db: Db, run: string, item: Item, sourceVersion: number, judgement: Judgement, at: Date): void {
  const { position } = judgement;
  db.prepare(
    "INSERT INTO auto_sample_judgement (run, sample_id, rule_id, source_version, verdict, reason, evidence_field, evidence_segment, evidence_start, evidence_end, judged_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(run, item.sample_id, item.rule_id, sourceVersion, judgement.verdict, judgement.reason, position?.field ?? null, position?.segment ?? null, position?.start ?? null, position?.end ?? null, at.toISOString());
}


const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** What keeps every item back: the switch, then the judgements of the UTC day read from the file. */
function haltOf(scope: string, deps: SampleJudgeDeps, judgedToday: number): SampleJudgeHalt | null {
  if (!deps.enabled(scope)) return "judge-off";
  if (judgedToday >= SAMPLE_JUDGE_DAILY_LIMIT) return "daily-limit";
  return null;
}

/**
 * The open items of the samples drawn in the last 28 days that the run has not delivered yet, newest sample first, each
 * with the prompt for its window as the server builds it now, at most `limit` and what the UTC day has left. While the switch is off nothing goes out. An item
 * whose rule or source is erased, which the sample withdrew, or which has no window to show is counted, never sent.
 * Building a window may store readings of an old source; nothing else is written.
 */
export function pendingItems(db: Db, scope: string, deps: SampleJudgeDeps, request: SamplePendingRequest): SamplePendingAnswer {
  const now = deps.now();
  const answer: SamplePendingAnswer = {
    scope,
    model: deps.model,
    prompt_version: SAMPLE_JUDGE_PROMPT_VERSION,
    answer_schema: sampleJudgeAnswerSchema(),
    items: [],
    skipped: { erased: 0, withdrawn: 0, secret: 0, attachment: 0, "no-window": 0 },
    judged_today: judgedSince(db, utcDayStart(now)),
    daily_limit: SAMPLE_JUDGE_DAILY_LIMIT,
    halted: null,
    left: 0,
    exhausted: exhausted(db, now),
  };
  answer.halted = haltOf(scope, deps, answer.judged_today);
  if (answer.halted !== null) return answer;
  const room = Math.min(request.limit, SAMPLE_JUDGE_DAILY_LIMIT - answer.judged_today);
  for (const item of candidates(db, now, request.run)) {
    if (answer.items.length >= room) {
      answer.left += 1;
      continue;
    }
    const prepared = prepare(db, item, deps.agentEmails);
    if (!prepared.ok) {
      answer.skipped[prepared.skip] += 1;
      continue;
    }
    const pending: SamplePendingItem = {
      sample_id: item.sample_id,
      rule_id: item.rule_id,
      source_version: prepared.sourceVersion,
      window_sha256: sha256(prepared.window),
      prompt: renderSampleJudgePrompt({ kind: item.kind, statement: item.statement, window: prepared.window }),
    };
    answer.items.push(pending);
  }
  return answer;
}

/** Carries the status out of the transaction that rolls back the readings its windows may have stored. */
class Counted extends Error {
  constructor(readonly status: SampleJudgeStatus) {
    super("counted");
  }
}

function lastRun(db: Db): SampleJudgeStatus["last_run"] {
  const newest = db.prepare("SELECT run, judged_at FROM auto_sample_judgement WHERE run IS NOT NULL ORDER BY seq DESC LIMIT 1").get() as { run: string; judged_at: string } | undefined;
  if (newest === undefined) return null;
  const verdicts: Record<SampleJudgeVerdict, number> = { right: 0, wrong: 0, advert: 0, worthless: 0, failed: 0 };
  const rows = db.prepare("SELECT verdict, count(*) AS n FROM auto_sample_judgement WHERE run = ? GROUP BY verdict").all(newest.run) as { verdict: SampleJudgeVerdict; n: number }[];
  for (const row of rows) verdicts[row.verdict] = row.n;
  return { run: newest.run, last_at: newest.judged_at, verdicts };
}

function failedInARow(db: Db): number {
  const reasons = db.prepare("SELECT reason FROM auto_sample_judgement WHERE run IS NOT NULL ORDER BY seq DESC LIMIT 3").pluck().all() as string[];
  const other = reasons.findIndex((reason) => reason !== "judge-failed");
  return other === -1 ? reasons.length : other;
}

/**
 * What the external judge has left in a scope and how its newest run went (D490), for the ops route and `doctor`: every
 * open item of the last 28 days goes through the same `prepare` as a fetch, in a transaction that is rolled back, so the
 * count is what the runner would get and nothing is stored. Run and counts come from stored rows only.
 */
export function judgeStatus(db: Db, scope: string, deps: SampleJudgeDeps): SampleJudgeStatus {
  const now = deps.now();
  const staleBefore = new Date(now.getTime() - SAMPLE_JUDGE_STALE_DAYS * MS_PER_DAY).toISOString();
  const status: SampleJudgeStatus = {
    scope,
    enabled: deps.enabled(scope),
    model: deps.model,
    open: 0,
    skipped: { erased: 0, withdrawn: 0, secret: 0, attachment: 0, "no-window": 0 },
    stale: 0,
    oldest_open_drawn_at: null,
    exhausted: exhausted(db, now),
    judged_today: judgedSince(db, utcDayStart(now)),
    daily_limit: SAMPLE_JUDGE_DAILY_LIMIT,
    last_run: lastRun(db),
    failed_in_a_row: failedInARow(db),
  };
  try {
    db.transaction(() => {
      for (const item of candidates(db, now, null)) {
        const prepared = prepare(db, item, deps.agentEmails);
        if (!prepared.ok) {
          status.skipped[prepared.skip] += 1;
          continue;
        }
        status.open += 1;
        if (item.drawn_at < staleBefore) status.stale += 1;
        if (status.oldest_open_drawn_at === null || item.drawn_at < status.oldest_open_drawn_at) status.oldest_open_drawn_at = item.drawn_at;
      }
      throw new Counted(status);
    })();
  } catch (error) {
    if (error instanceof Counted) return error.status;
    throw error;
  }
  return status;
}

export type DeliverResult = { ok: true; answer: SampleJudgementAnswer } | { ok: false; error: SampleJudgementError; skip?: SampleJudgeSkip };

/** Carries a refusal out of the transaction it rolls back, with the readings a window's build may have stored. */
class Refused extends Error {
  constructor(readonly result: Extract<DeliverResult, { ok: false }>) {
    super(result.error);
  }
}

const refuse = (error: SampleJudgementError, skip?: SampleJudgeSkip): never => {
  throw new Refused(skip === undefined ? { ok: false, error } : { ok: false, error, skip });
};

/** The row a delivery stands for already: the same run's for this item, else the item's final judgement. */
function storedFor(db: Db, request: SampleJudgementRequest): { verdict: SampleJudgeVerdict; reason: SampleJudgeReason } | undefined {
  return db
    .prepare("SELECT verdict, reason FROM auto_sample_judgement WHERE sample_id = @sample AND rule_id = @rule AND (run = @run OR verdict <> 'failed') ORDER BY run = @run DESC, seq LIMIT 1")
    .get({ sample: request.sample_id, rule: request.rule_id, run: request.run }) as { verdict: SampleJudgeVerdict; reason: SampleJudgeReason } | undefined;
}

function deliverIn(db: Db, scope: string, deps: SampleJudgeDeps, request: SampleJudgementRequest): SampleJudgementAnswer {
  const now = deps.now();
  if (!deps.enabled(scope)) refuse("sample-judge-off");
  if (db.prepare("SELECT 1 FROM auto_sample_item WHERE sample_id = ? AND rule_id = ?").get(request.sample_id, request.rule_id) === undefined) refuse("sample-item-unknown");
  const stored = storedFor(db, request);
  if (stored !== undefined) return { stored: false, ...stored };
  const item = openItem(db, request, now) ?? refuse("sample-item-closed");
  const prepared = prepare(db, item, deps.agentEmails);
  if (!prepared.ok) return refuse("sample-item-skipped", prepared.skip);
  if (prepared.sourceVersion !== request.source_version || sha256(prepared.window) !== request.window_sha256) refuse("sample-window-changed");
  if (judgedSince(db, utcDayStart(now)) >= SAMPLE_JUDGE_DAILY_LIMIT) refuse("sample-judge-daily-limit");
  const judgement: Judgement = "answer" in request.outcome ? judgementOf(db, prepared, request.outcome.answer) : { verdict: "failed", reason: "judge-failed", position: null };
  record(db, request.run, item, prepared.sourceVersion, judgement, now);
  return { stored: true, verdict: judgement.verdict, reason: judgement.reason };
}

/**
 * One judgement of the external runner for one item, checked in this order and stored only at the end: the switch, the
 * item, a delivery of the same run or a final judgement already stored (answered as stored, nothing written), the item
 * still open, its rule and source still sendable and not withdrawn, its window unchanged since the fetch, the daily limit.
 * The answer is parsed and its evidence looked up in the stored source as for D479; an unusable answer is `failed`, never
 * silently `right`. A runner that got no answer delivers `judge-failed`, which uses an attempt of the UTC day only.
 */
export function deliverJudgement(db: Db, scope: string, deps: SampleJudgeDeps, request: SampleJudgementRequest): DeliverResult {
  try {
    return { ok: true, answer: db.transaction(() => deliverIn(db, scope, deps, request))() };
  } catch (error) {
    if (error instanceof Refused) return error.result;
    throw error;
  }
}
