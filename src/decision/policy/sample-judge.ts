import type { SampleJudgePort } from "../../contracts/ports.js";
import type { Db } from "../../db/connection.js";
import { locateEvidence, type EvidencePosition } from "../../domain/evidence.js";
import { supportWindow } from "../../domain/kinds/support-window.js";
import { targetsSendable } from "../../domain/redacted.js";
import { latestSourceVersion, readSourceVersion } from "../../domain/source-read.js";
import { MS_PER_DAY, SAMPLE_BRAKE, sampleVerdictOf } from "../../trust/sample.js";
import { SampleJudgeAnswer, type SampleJudgeHalt, type SampleJudgeReason, type SampleJudgeRunAnswer, type SampleJudgeVerdict } from "../../trust/sample-judge-schemas.js";
import { findSecrets } from "./secrets.js";

/*
 * The sample judge (D479, measure only): a model call without tools classifies each item of the weekly sample (D458)
 * against the window of its stored source as right, wrong, advert or worthless, each with a fixed reason. The single
 * writer of `auto_sample_judgement` and `auto_sample_judge_run` (scope 0070). It writes no decision, no release of the
 * brake and no retract, and `brakeOf` reads nothing of it: a source that pushes the judge can move a measured value,
 * never an adoption. Not wired yet: nothing outside the tests calls it; the ops wiring in `src/main.ts` shall be its only
 * caller.
 */

/** The grant the wiring shall book the judge's model calls on, with a monthly cap: the policy measures, no caller does. */
export const SAMPLE_JUDGE_GRANT = "service:sample-judge";

/** Judge calls per scope and UTC day: a week's sample is at most 50 items (`auto_sample.size`), so a day holds two weeks. */
export const SAMPLE_JUDGE_DAILY_LIMIT = 100;

/** Items one run reads at most: four weeks of the largest sample. */
export const SAMPLE_JUDGE_PAGE = 200;

/**
 * Failed judgements an item may get: in all where the judge answered and its answer could not be used, per UTC day where
 * no answer came, so an outage does not use an item up.
 */
export const SAMPLE_JUDGE_ATTEMPTS = 3;

export interface SampleJudgeDeps {
  /** Whether the operator lets this scope's sample go to the model; read before every call. */
  enabled: (scope: string) => boolean;
  judge: SampleJudgePort;
  /** What the grant `service:sample-judge` spent of its monthly cap so far (booked usage); anything but 0 up to below 1 halts, NaN and a negative share too. */
  budgetShare: () => number;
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

function candidates(db: Db, now: Date): Item[] {
  return db
    .prepare(`${OPEN} AND s.drawn_at >= @since ORDER BY s.id DESC, i.rule_id LIMIT @limit`)
    .all({ today: utcDayStart(now).toISOString(), since: windowStart(now), limit: SAMPLE_JUDGE_PAGE }) as Item[];
}

/** The item again, as it stands now: undefined once it has a final judgement or used up its attempts. */
function reread(db: Db, item: Item, now: Date): Item | undefined {
  return db.prepare(`${OPEN} AND i.sample_id = @sample AND i.rule_id = @rule`).get({ today: utcDayStart(now).toISOString(), sample: item.sample_id, rule: item.rule_id }) as Item | undefined;
}

function exhausted(db: Db, now: Date): number {
  return db.prepare(`SELECT count(*) FROM (${UNJUDGED} AND ${ANSWERED_FAILURES} >= ${String(SAMPLE_JUDGE_ATTEMPTS)} AND s.drawn_at >= ?)`).pluck().get(windowStart(now)) as number;
}

const targetsOf = (item: Item): string[] => [`rule/${item.rule_id}`, ...(item.source_id === null ? [] : [`source/${item.source_id}`])];

const utcDayStart = (now: Date): Date => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

function judgedSince(db: Db, since: Date): number {
  return db.prepare("SELECT count(*) FROM auto_sample_judgement WHERE judged_at >= ?").pluck().get(since.toISOString()) as number;
}

/** What holds the next call back, read from the file before each: the switch, the daily limit, then the grant's whole monthly cap. */
function haltBefore(db: Db, scope: string, deps: SampleJudgeDeps): SampleJudgeHalt | null {
  if (!deps.enabled(scope)) return "judge-off";
  if (judgedSince(db, utcDayStart(deps.now())) >= SAMPLE_JUDGE_DAILY_LIMIT) return "daily-limit";
  const share = deps.budgetShare();
  if (!(share >= 0 && share < 1)) return "budget";
  return null;
}

type Prepared = { ok: true; window: string; sourceId: string; sourceVersion: number } | { ok: false; skip: keyof SampleJudgeRunAnswer["skipped"] };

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
  const parsed = SampleJudgeAnswer.safeParse(raw);
  if (!parsed.success) return { verdict: "failed", reason: "answer-invalid", position: null };
  const answer = parsed.data;
  if (!("evidence" in answer)) return { verdict: answer.verdict, reason: answer.reason, position: null };
  const source = readSourceVersion(db, prepared.sourceId, prepared.sourceVersion);
  const position = source === undefined ? null : locateEvidence(source, prepared.window, answer.evidence);
  return position === null ? { verdict: "failed", reason: "evidence-unchecked", position: null } : { verdict: answer.verdict, reason: answer.reason, position };
}

function record(db: Db, item: Item, sourceVersion: number, judgement: Judgement, at: Date): void {
  const { position } = judgement;
  db.prepare(
    "INSERT INTO auto_sample_judgement (sample_id, rule_id, source_version, verdict, reason, evidence_field, evidence_segment, evidence_start, evidence_end, judged_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(item.sample_id, item.rule_id, sourceVersion, judgement.verdict, judgement.reason, position?.field ?? null, position?.segment ?? null, position?.start ?? null, position?.end ?? null, at.toISOString());
}

function blank(db: Db, scope: string, deps: SampleJudgeDeps, dryRun: boolean): SampleJudgeRunAnswer {
  const share = deps.budgetShare();
  return {
    scope,
    run: null,
    dry_run: dryRun,
    examined: 0,
    judged: 0,
    verdicts: { right: 0, wrong: 0, advert: 0, worthless: 0, failed: 0 },
    skipped: { erased: 0, withdrawn: 0, secret: 0, attachment: 0, "no-window": 0 },
    judged_today: judgedSince(db, utcDayStart(deps.now())),
    daily_limit: SAMPLE_JUDGE_DAILY_LIMIT,
    budget_share: share >= 0 && Number.isFinite(share) ? share : null,
    halted: null,
    left: 0,
    exhausted: exhausted(db, deps.now()),
  };
}

/** Scope files a run is on: a second run waits for no one, it halts as `running`. */
const running = new WeakSet<Db>();

/**
 * One run of the sample judge over the unjudged items of the samples drawn in the last 28 days, newest sample first.
 * While `enabled` says no for the scope nothing is sent or stored. One run per scope file at a time. Before every call the
 * item is read again and its rule and source checked against tombstones, and the port asks `stillSendable` after each of
 * its waits (D471, D472), so an erased source is never sent; after the call both are read again, so an item erased or
 * judged meanwhile gets no row. A run halts at the daily limit, at the grant's
 * monthly cap or when the port refuses for a cap; the halt is named in the answer and in its run row. A dry run calls no
 * judge and stores nothing.
 */
export async function judgeSample(db: Db, scope: string, deps: SampleJudgeDeps, request: { dryRun: boolean }): Promise<SampleJudgeRunAnswer> {
  if (!deps.enabled(scope)) return { ...blank(db, scope, deps, request.dryRun), halted: "judge-off" };
  if (request.dryRun) return dryRun(db, scope, deps);
  if (running.has(db)) return { ...blank(db, scope, deps, false), halted: "running" };
  running.add(db);
  try {
    return await run(db, scope, deps);
  } finally {
    running.delete(db);
  }
}

async function run(db: Db, scope: string, deps: SampleJudgeDeps): Promise<SampleJudgeRunAnswer> {
  const answer = blank(db, scope, deps, false);
  const items = candidates(db, deps.now());
  for (const [index, listed] of items.entries()) {
    const halted = await judgeOne(db, scope, deps, listed, answer);
    if (halted !== null) {
      answer.halted = halted;
      answer.left = items.length - index;
      break;
    }
  }
  answer.judged_today = judgedSince(db, utcDayStart(deps.now()));
  answer.exhausted = exhausted(db, deps.now());
  const row = db
    .prepare("INSERT INTO auto_sample_judge_run (finished_at, examined, judged, failed, halted) VALUES (?, ?, ?, ?, ?)")
    .run(deps.now().toISOString(), answer.examined, answer.judged, answer.verdicts.failed, answer.halted);
  answer.run = Number(row.lastInsertRowid);
  return answer;
}

/** One item; a halt reason when the run stops before it, else null once it is counted. */
async function judgeOne(db: Db, scope: string, deps: SampleJudgeDeps, listed: Item, answer: SampleJudgeRunAnswer): Promise<SampleJudgeHalt | null> {
  // The list was read before the earlier calls' awaits: an erasure or a final judgement since then must stop this item.
  const item = reread(db, listed, deps.now());
  if (item === undefined) return null;
  const prepared = prepare(db, item, deps.agentEmails);
  if (!prepared.ok) {
    answer.examined += 1;
    answer.skipped[prepared.skip] += 1;
    return null;
  }
  const halted = haltBefore(db, scope, deps);
  if (halted !== null) return halted;
  const result = await deps.judge.judge({ scope, kind: item.kind, statement: item.statement, window: prepared.window, stillSendable: () => targetsSendable(db, targetsOf(item)) });
  if (!result.judged && result.reason !== "failed") return result.reason === "budget" ? "budget" : "judge-off";
  if (!targetsSendable(db, targetsOf(item))) {
    answer.examined += 1;
    answer.skipped.erased += 1;
    return null;
  }
  if (reread(db, item, deps.now()) === undefined) return null;
  const judgement: Judgement = result.judged ? judgementOf(db, prepared, result.answer) : { verdict: "failed", reason: "judge-failed", position: null };
  record(db, item, prepared.sourceVersion, judgement, deps.now());
  answer.examined += 1;
  answer.judged += 1;
  answer.verdicts[judgement.verdict] += 1;
  return null;
}

/** Carries the answer of a dry run out of the transaction it rolls back. */
class DryRunDone extends Error {
  constructor(readonly answer: SampleJudgeRunAnswer) {
    super("dry run");
  }
}

/**
 * The items as a real run would read them, without a judge call: what it would send and skip (the window's build may store
 * readings of an old source, rolled back here), and what would halt it before its first call.
 */
function dryRun(db: Db, scope: string, deps: SampleJudgeDeps): SampleJudgeRunAnswer {
  try {
    db.transaction(() => {
      const answer = blank(db, scope, deps, true);
      for (const item of candidates(db, deps.now())) {
        const prepared = prepare(db, item, deps.agentEmails);
        answer.examined += 1;
        if (!prepared.ok) answer.skipped[prepared.skip] += 1;
      }
      answer.halted = haltBefore(db, scope, deps);
      throw new DryRunDone(answer);
    })();
  } catch (error) {
    if (error instanceof DryRunDone) return error.answer;
    throw error;
  }
  throw new Error("dry run ended without an answer");
}
