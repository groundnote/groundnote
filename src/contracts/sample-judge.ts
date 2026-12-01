import { z } from "zod";
import { RULE_ID } from "../domain/ids.js";
import { SAMPLE_JUDGE_HALTS, SAMPLE_JUDGE_SKIPS, SAMPLE_JUDGE_VERDICTS, SampleJudgeReasonSchema } from "../trust/sample-judge-schemas.js";
import { RenderedPrompt } from "./extraction.js";

/*
 * The external sample judge (D490): a runner outside the service fetches the open items of the weekly sample with a
 * prompt the server renders, asks a model without tools and delivers its raw answer per item. The server parses and checks
 * it as for D479 and stays the only writer of the judgements; the runner owns only `run` and `outcome`.
 */

/** The runner's id of one run, fresh per run; a repeated delivery of the same run stores nothing a second time. */
export const RunId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const RuleId = z.string().regex(RULE_ID);
const Count = z.number().int().nonnegative();
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * Items one fetch hands out at most (D490): the window leaves the server with the fetch, and a tombstone set after it stops
 * no model call of the runner, so each fetch carries one item the runner judges at once.
 */
export const SAMPLE_PENDING_MAX = 1;

/** `POST /v1/approval/:scope/sample/pending`, right `judge`. A POST, since building a window may store readings of an old source. */
export const SamplePendingRequest = z
  .object({
    run: RunId,
    limit: z.number().int().min(1).max(SAMPLE_PENDING_MAX).default(SAMPLE_PENDING_MAX),
  })
  .strict();
export type SamplePendingRequest = z.infer<typeof SamplePendingRequest>;

export const SamplePendingItem = z
  .object({
    sample_id: z.number().int().positive(),
    rule_id: RuleId,
    source_version: z.number().int().positive(),
    /** SHA-256 of the window as the server built it for this answer; a delivery names it back. */
    window_sha256: Sha256,
    prompt: RenderedPrompt,
  })
  .strict();
export type SamplePendingItem = z.infer<typeof SamplePendingItem>;

const SkipCounts = z.object(Object.fromEntries(SAMPLE_JUDGE_SKIPS.map((s) => [s, Count])) as Record<(typeof SAMPLE_JUDGE_SKIPS)[number], typeof Count>).strict();

export const SamplePendingAnswer = z
  .object({
    scope: z.string(),
    /** `approval.auto_sample.judge.model`: the runner asks this model; null without the block, when nothing goes out. */
    model: z.string().min(1).max(100).nullable(),
    prompt_version: z.string().min(1).max(20),
    /** JSON Schema of the answer, the result under `answer`, for a model CLI that enforces one; the server still checks it. */
    answer_schema: z.record(z.string(), z.unknown()),
    items: z.array(SamplePendingItem).max(SAMPLE_PENDING_MAX),
    skipped: SkipCounts,
    judged_today: Count,
    daily_limit: Count,
    /** Set when no item goes out at all: the switch is off, or the scope reached its judgements of the UTC day. */
    halted: z.enum(SAMPLE_JUDGE_HALTS).nullable(),
    /** Open items beyond this answer: the next fetch hands them out. */
    left: Count,
    /** Items of the 28 days that used up their attempts without a judgement; asked no more. */
    exhausted: Count,
  })
  .strict();
export type SamplePendingAnswer = z.infer<typeof SamplePendingAnswer>;

/** `POST /v1/approval/:scope/sample/judgements`, right `judge`. One item per call. */
export const SampleJudgementRequest = z
  .object({
    run: RunId,
    sample_id: z.number().int().positive(),
    rule_id: RuleId,
    source_version: z.number().int().positive(),
    window_sha256: Sha256,
    outcome: z.union([
      /** The model's raw answer; the server parses it and looks its evidence up in the stored source. */
      z.object({ answer: z.unknown() }).strict(),
      /** No answer came: a timeout, a spent quota, the CLI ended with an error. */
      z.object({ failed: z.literal("judge-failed") }).strict(),
    ]),
  })
  .strict();
export type SampleJudgementRequest = z.infer<typeof SampleJudgementRequest>;

export const SampleJudgementAnswer = z
  .object({
    /** False: the same run delivered this item before, or the item had its final judgement; the stored one is named. */
    stored: z.boolean(),
    verdict: z.enum(SAMPLE_JUDGE_VERDICTS),
    reason: SampleJudgeReasonSchema,
  })
  .strict();
export type SampleJudgementAnswer = z.infer<typeof SampleJudgementAnswer>;

/** Why a delivery stores nothing, in the order they are checked. */
export const SAMPLE_JUDGEMENT_ERRORS = ["sample-judge-off", "sample-item-unknown", "sample-item-closed", "sample-item-skipped", "sample-window-changed", "sample-judge-daily-limit"] as const;
export type SampleJudgementError = (typeof SAMPLE_JUDGEMENT_ERRORS)[number];

/** Days after its draw an open item counts as missed: a weekly sample whose runner did not come within the week. */
export const SAMPLE_JUDGE_STALE_DAYS = 8;

const VerdictCounts = z.object(Object.fromEntries(SAMPLE_JUDGE_VERDICTS.map((v) => [v, Count])) as Record<(typeof SAMPLE_JUDGE_VERDICTS)[number], typeof Count>).strict();

/**
 * `GET /ops/approval/:scope/sample/judge` and `doctor` `approval-sample-judge` (D490): what the external judge has left and
 * how its newest run went, counted from stored rows, never the runner's word. Building the windows is a dry run, rolled back.
 */
export const SampleJudgeStatus = z
  .object({
    scope: z.string(),
    enabled: z.boolean(),
    model: z.string().min(1).max(100).nullable(),
    /** Items the next fetches would hand out, the UTC day's limit aside. */
    open: Count,
    skipped: SkipCounts,
    /** Open items of a sample drawn more than `SAMPLE_JUDGE_STALE_DAYS` ago: no runner judged them in time. */
    stale: Count,
    oldest_open_drawn_at: z.iso.datetime().nullable(),
    exhausted: Count,
    judged_today: Count,
    daily_limit: Count,
    /** The run with the newest delivery and its stored judgements per class; null before the first. */
    last_run: z.object({ run: RunId, last_at: z.iso.datetime(), verdicts: VerdictCounts }).strict().nullable(),
    /** How many of the newest three deliveries in a row came without an answer (`judge-failed`). */
    failed_in_a_row: Count,
  })
  .strict();
export type SampleJudgeStatus = z.infer<typeof SampleJudgeStatus>;
