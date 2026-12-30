import { listCostUsd, type TokenPrice } from "../config/memory/prices.js";
import type { RenderedPrompt } from "../contracts/extraction.js";
import { SYSTEM_PROMPT_CHARS } from "./prompt.js";
import { segmentsIn, WINDOW_MAX_CHARS, windowsOf, type NumberedSegment } from "./segments.js";

/**
 * What a job needs before its first call (D436): measured from the segments and the rendered prompts, without a
 * provider call, so a job its `max_tokens_per_job` cannot carry waits in `budget` instead of failing after the
 * spending. The log line `extraction-estimate` sets need beside booked tokens and calibrates the factor.
 */

/** Characters per input token: German and the digits of invoices tokenize worse than the 4 of stage c. */
export const EXTRACTION_CHARS_PER_TOKEN = 3;
/** Output tokens expected per call; `MAX_OUTPUT_TOKENS` stays the cap of a call. */
export const OUTPUT_TOKENS_EXPECTED = 4_000;
/**
 * What a call of the subscription runner charges for its input over the estimate of it (D450). `claude -p
 * --json-schema` sends the schema as a tool and writes the whole prompt to the cache, then reads it back for the
 * structured answer: on a synthetic window of 45 741 characters (estimate 15 247) it wrote 26 668 and read 25 554
 * tokens with a cold cache, charged 35 894 at claude-sonnet-5-5, 2.35 times the estimate; with the prefix cached it
 * wrote 12 628 and read 39 681, 1.30 times (2026-11-19). The cold cache is the bound, rounded up.
 */
export const EXTERNAL_INPUT_FACTOR = 2.4;

/**
 * The input factor of the runner that calls a job: the subscription runner's for `external` on the live lane, 1 for the
 * API of `internal` and of the batch runner, which calls the batch lane whatever runner serves the live one (review R3).
 */
export function inputFactorOf(runner: "external" | "internal", lane: "live" | "batch"): number {
  return runner === "external" && lane === "live" ? EXTERNAL_INPUT_FACTOR : 1;
}

/** A claim holds at most this many windows (`ClaimedJob.windows`); a longer source waits as `job-limit` (D436). */
export const MAX_WINDOWS = 200;

export interface JobNeed {
  /** Every window once. */
  tokens: number;
  /** The largest window: one retry of it. */
  largest: number;
  windows: number;
}

function needOf(each: readonly number[]): JobNeed {
  return { tokens: each.reduce((sum, t) => sum + t, 0), largest: Math.max(0, ...each), windows: each.length };
}

const tokensOf = (chars: number, factor: number): number => Math.ceil((chars / EXTRACTION_CHARS_PER_TOKEN) * factor) + OUTPUT_TOKENS_EXPECTED;

/**
 * A lower bound from the segment text alone, before any pack is built: a source of hundreds of millions of characters
 * is measured without a search for candidates (D436). The rendered prompt only adds to it.
 */
export function textNeed(segments: readonly NumberedSegment[], factor: number): JobNeed {
  return needOf(windowsOf(segments).map((bounds) => tokensOf(segmentsIn(segments, bounds).reduce((sum, s) => sum + s.text.length, 0), factor)));
}

/**
 * The fixed part of every call before its pack is built, on the yardstick of `promptNeed` (3 characters per token):
 * system prompt, output schema and the frame of a window without candidates come to about 9 500 since the rules of
 * `p5` and `p6` (D476, D501; under `p3` M1 billed about 7 100 real input tokens for a mail of one window,
 * docs/practice-findings.md, on a share of about 8 900). 10 000 leaves room for participants, so a claim does not
 * reserve less than `prepare` then measures; candidates and a long `graph.relation_kinds` add to it, and `prepare`
 * checks the cap again.
 */
export const PROMPT_FIXED_TOKENS = 10_000;

/**
 * The estimate a claim reserves by before any pack exists (D436): characters of the segments in their windows plus the
 * fixed part of each call, both input taken by the runner's `factor` (D450); no search, no rendering. `prepare` replaces
 * it with the measured need.
 */
export function claimNeed(segments: readonly NumberedSegment[], factor: number): JobNeed {
  const text = textNeed(segments, factor);
  const fixed = Math.ceil(PROMPT_FIXED_TOKENS * factor);
  return { tokens: text.tokens + text.windows * fixed, largest: text.windows === 0 ? 0 : text.largest + fixed, windows: text.windows };
}

/** The need of the rendered windows: system, user and output schema of every call, the input by the runner's `factor`. */
export function promptNeed(prompts: readonly RenderedPrompt[], schema: unknown, factor: number): JobNeed {
  const schemaChars = JSON.stringify(schema).length;
  return needOf(prompts.map((p) => tokensOf(p.system.length + p.user.length + schemaChars, factor)));
}

/** The estimated input of one call, by the runner's `factor`: what a runner checks against the rest of its grant before it calls. */
export function inputTokens(prompt: RenderedPrompt, schema: unknown, factor: number): number {
  return Math.ceil(((prompt.system.length + prompt.user.length + JSON.stringify(schema).length) / EXTRACTION_CHARS_PER_TOKEN) * factor);
}

/** Tokens the limit must allow: every window once and the largest again, for one retry. */
export function neededWithRetry(need: JobNeed): number {
  return need.tokens + need.largest;
}

/**
 * The mark of the estimate in force for a runner's `factor` (D451): the need with retry it gives one window of
 * `WINDOW_MAX_CHARS` characters. A job that ran out of its estimate carries it in `token-estimate-exhausted:<mark>`;
 * any change of the calibration (characters per token, expected output, the factor) moves it, and so does another
 * runner or lane. Only the very mark it ran out of would end such a job again.
 */
export function estimateMark(factor: number): number {
  return neededWithRetry(needOf([tokensOf(WINDOW_MAX_CHARS, factor)]));
}

/** The system prompt of one call on the yardstick of the estimate. */
const SYSTEM_PROMPT_TOKENS = Math.ceil(SYSTEM_PROMPT_CHARS / EXTRACTION_CHARS_PER_TOKEN);

/**
 * What the grant of a measured job of `windows` windows is expected to cost (D446): an estimate, no bound. Every call,
 * the retry included, its `OUTPUT_TOKENS_EXPECTED` at the output rate, its system prompt as a cache write, the rest of
 * the grant at the input rate. Most of a job is input, so this is far below every token at the dearest rate
 * (`maxCostUsd`), which stays the bound: a call may spend the rest of the grant on output (up to 16 000 tokens on the
 * API runners, unlimited on the subscription CLI), and only the dearest rate holds for any split.
 */
export function grantEstimateUsd(granted: number, windows: number, price: TokenPrice): number {
  const calls = windows + 1;
  const output = Math.min(granted, calls * OUTPUT_TOKENS_EXPECTED);
  const written = Math.min(granted - output, calls * SYSTEM_PROMPT_TOKENS);
  return listCostUsd({ input_tokens: granted - output, output_tokens: output, cache_creation_input_tokens: written }, price);
}
