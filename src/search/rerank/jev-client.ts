import { z } from "zod";

/**
 * The only module that calls `api.typesafe.ai` (docs/search/stages-b-c.md §3, §4, §7): one request
 * per scope with every candidate statement, positional question ids, the question and criteria of
 * the measurement (eval/jev on feat/jev-eval). The API key goes into the Authorization header and
 * nowhere else: never into a result, an error text or a log line.
 */

/**
 * Price table of the pinned JEV models in nano-USD per input token (0.042 USD per million; output is free).
 * jev-1.16.0 is here for the measurements in `eval/` only: `search.reranker.model` accepts jev-1.14.0 alone, and every
 * server path takes its model from there. It costs half until 2026-12-31 (https://docs.typesafe.ai/models); the table
 * holds the price after that, so a cap never books too little.
 */
export const JEV_MODELS = { "jev-1.14.0": { nanoUsdPerInputToken: 42 }, "jev-1.16.0": { nanoUsdPerInputToken: 42 } } as const;
export type JevModel = keyof typeof JEV_MODELS;

export const JEV_URL = "https://api.typesafe.ai/v1/systemone";

/** HTTP requests one `score` call sends at most: the first and a single retry on 429/529. */
export const MAX_REQUESTS_PER_SCORE = 2;

/** Wait before the single retry on 429/529 when the provider sends no usable `Retry-After`. */
export const DEFAULT_RETRY_MS = 200;

/** Fixed text of the measurement; changing it is a re-measure, like a new model. */
export const RELEVANCE_QUESTION = {
  question:
    "Is the stored rule relevant to the incoming request, i.e. would someone handling this request need to know or apply this rule?",
  criteria: {
    true: "The rule concerns the same topic, object or process the request is about and helps to answer or handle it, even if it is worded differently or written in another language.",
    false: "The rule is about a different topic, or only shares a word that has a different meaning in the request.",
  },
} as const;

/**
 * The coverage verdict (J1 of the evaluation, docs/memory/output.md). One question over the heads an
 * answer keeps, so it says what the score per head cannot: whether any of them answers the request.
 * Same data as the relevance question, so it needs no switch of its own. Fixed text, like that one.
 */
export const COVERAGE_QUESTION = {
  question: "Does at least one of the stored rules answer or settle the incoming request?",
  criteria: {
    true: "A stored rule states what someone handling this request needs: it answers the question or settles the case, even if worded differently or written in another language.",
    false: "None of the stored rules answers the request: they only touch the same topic or share words with it.",
  },
} as const;

/** Characters of the request text sent as `state.request` (statements are at most 500 each already). */
export const MAX_REQUEST_CHARS = 4000;

/** Largest answer body read; a longer one is `invalid` (50 scores fit in a few kB). */
export const MAX_ANSWER_BYTES = 1024 * 1024;

/**
 * Characters per token of the cost estimate for a request without reported usage. About four
 * characters per token is the usual ratio of BPE tokenizers on English and German text; the
 * estimate runs over the whole request body (JSON framing and the fixed question per statement
 * included), so it rather books too much than too little, which is the safe side for a hard cap.
 */
export const CHARS_PER_ESTIMATED_TOKEN = 4;

/** `withdrawn`: the caller's `stillSendable` said no before a request, so nothing more was sent (D471). */
export type JevFailure = "timeout" | "network" | "http" | "invalid" | "withdrawn";

/**
 * What one `score` call costs: every HTTP request sent (a retry after 429/529 is a second one).
 * A request without reported usage (timeout, network, HTTP error, invalid answer) is unmetered
 * and booked with {@link estimatedInputTokens} of its body.
 */
export interface JevUsage {
  calls: number;
  unmeteredCalls: number;
  inputTokens: number;
  outputTokens: number;
}

export type JevResult =
  | { ok: true; scores: number[]; usage: JevUsage }
  | { ok: false; reason: JevFailure; status: number | null; usage: JevUsage };

export interface JevInput {
  query: string;
  statements: readonly string[];
  /** Monotonic ms (same clock as `now`); nothing is sent or awaited past it. */
  deadline: number;
  signal: AbortSignal;
  /** As {@link JevAsk.stillSendable}: asked right before every request (D472). */
  stillSendable: () => boolean;
}

export interface JevClient {
  /** One score per statement, in their order. */
  score(input: JevInput): Promise<JevResult>;
}

/**
 * Any yes/no question to JEV, one `noul` per item, for the other uses of this phase (quote support,
 * relation verdict, coverage). The state is read once; each item adds its fields to the question's
 * instructions. Every text is clipped like the request; ids and scope names never belong in it.
 */
export interface JevAsk {
  question: string;
  criteria: { true: string; false: string };
  state: Readonly<Record<string, string>>;
  items: readonly Readonly<Record<string, string>>[];
  deadline: number;
  signal: AbortSignal;
  /**
   * Asked right before every request, the first and a retry: false sends nothing more and answers `withdrawn` (D471). The
   * body was built before the waits for a place and for a retry; an erasure committed meanwhile must stop it.
   */
  stillSendable: () => boolean;
}

/** The general form beside `score`; one score per item, in their order. */
export interface JevAsker {
  ask(input: JevAsk): Promise<JevResult>;
}

export interface JevClientDeps {
  apiKey: string;
  model: JevModel;
  fetch: typeof fetch;
  /** Monotonic ms. */
  now: () => number;
}

const Answer = z.object({
  answers: z.record(z.string(), z.object({ noul: z.number().min(0).max(1) })),
  usage: z.object({ input_tokens: z.number().int().min(0), output_tokens: z.number().int().min(0) }),
});

const Usage = z.object({ usage: Answer.shape.usage });

/** Input tokens booked for a request whose usage the provider did not report. */
export function estimatedInputTokens(body: string): number {
  return Math.ceil(body.length / CHARS_PER_ESTIMATED_TOKEN);
}

/** At most {@link MAX_REQUEST_CHARS} code points, so a surrogate pair is never split. */
function clip(text: string): string {
  const chars = Array.from(text);
  return chars.length <= MAX_REQUEST_CHARS ? text : chars.slice(0, MAX_REQUEST_CHARS).join("");
}

/** The body of a question: positions as question ids, the item's fields beside the question. */
export function jevAskBody(model: JevModel, ask: Pick<JevAsk, "question" | "criteria" | "state" | "items">): string {
  const state = Object.fromEntries(Object.entries(ask.state).map(([key, text]) => [key, clip(text)]));
  const questions = Object.fromEntries(
    ask.items.map((item, i) => [
      String(i),
      { type: "noul", instructions: { question: ask.question, ...Object.fromEntries(Object.entries(item).map(([key, text]) => [key, clip(text)])) }, criteria: ask.criteria },
    ]),
  );
  return JSON.stringify({ model, state, questions });
}

function relevanceAsk(query: string, statements: readonly string[]): Pick<JevAsk, "question" | "criteria" | "state" | "items"> {
  return { ...RELEVANCE_QUESTION, state: { request: query }, items: statements.map((rule) => ({ rule })) };
}

/** The request body: positions as question ids, statements only, no rule ids or scope names. */
export function jevRequestBody(model: JevModel, query: string, statements: readonly string[]): string {
  return jevAskBody(model, relevanceAsk(query, statements));
}

/** The verdict: the statements once in the state, one question, no rule ids or scope names. */
export function coverageAsk(query: string, statements: readonly string[]): Pick<JevAsk, "question" | "criteria" | "state" | "items"> {
  const rules = statements.map((rule, i) => `${String(i + 1)}. ${rule}`).join("\n");
  return { ...COVERAGE_QUESTION, state: { request: query, rules }, items: [{}] };
}

/** `Retry-After` in ms (delta seconds or HTTP date); null when absent or unreadable. */
function retryAfterMs(header: string | null): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

class Expired extends Error {}

/** A signal that aborts at `deadline` or with `outer`; `clear` stops the timer. */
function deadlineSignal(outer: AbortSignal, deadline: number, now: () => number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const onAbort = (): void => {
    controller.abort(new Expired());
  };
  if (outer.aborted) onAbort();
  outer.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(onAbort, Math.max(0, deadline - now()));
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer);
      outer.removeEventListener("abort", onAbort);
    },
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Expired());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Expired());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

type Attempt =
  | { kind: "answer"; text: string | null }
  | { kind: "status"; status: number; retryAfter: number | null; text: string | null }
  | { kind: "timeout" }
  | { kind: "network" };

interface ReportedUsage {
  input_tokens: number;
  output_tokens: number;
}

/** Books one request: the reported usage, else the estimate of its body as an unmetered call. */
function book(usage: JevUsage, reported: ReportedUsage | null, body: string): void {
  usage.calls += 1;
  if (reported === null) {
    usage.unmeteredCalls += 1;
    usage.inputTokens += estimatedInputTokens(body);
    return;
  }
  usage.inputTokens += reported.input_tokens;
  usage.outputTokens += reported.output_tokens;
}

/**
 * The body as text, or null when it is longer than {@link MAX_ANSWER_BYTES} (then it is not read
 * further). Read as a stream so an endless or huge answer never sits in memory.
 */
async function readLimited(res: Response): Promise<string | null> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_ANSWER_BYTES) {
    await res.body?.cancel();
    return null;
  }
  if (res.body === null) return "";
  const reader: ReadableStreamDefaultReader<Uint8Array> = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Usage of a body that is not a valid answer, when the provider reported it anyway. */
function usageOf(text: string | null): ReportedUsage | null {
  if (text === null) return null;
  try {
    const parsed = Usage.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.usage : null;
  } catch {
    return null;
  }
}

/** The scores of a 200 answer, or null when it is not a complete valid answer; `reported` either way. */
function parseAnswer(text: string | null, count: number): { scores: number[] | null; reported: ReportedUsage | null } {
  if (text === null) return { scores: null, reported: null };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { scores: null, reported: null };
  }
  const parsed = Answer.safeParse(raw);
  if (!parsed.success) return { scores: null, reported: usageOf(text) };
  const { answers, usage } = parsed.data;
  const scores: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const answer = answers[String(i)];
    if (answer === undefined) return { scores: null, reported: usage };
    scores.push(answer.noul);
  }
  return { scores, reported: usage };
}

export function jevClient(deps: JevClientDeps): JevClient & JevAsker {
  const headers = { Authorization: `Bearer ${deps.apiKey}`, "Content-Type": "application/json" };

  async function attempt(body: string, signal: AbortSignal): Promise<Attempt> {
    try {
      const res = await deps.fetch(JEV_URL, { method: "POST", headers, body, signal });
      const text = await readLimited(res);
      if (res.ok) return { kind: "answer", text };
      return { kind: "status", status: res.status, retryAfter: retryAfterMs(res.headers.get("retry-after")), text };
    } catch {
      // The error object may carry request details; only its class matters here.
      return signal.aborted ? { kind: "timeout" } : { kind: "network" };
    }
  }

  /** One request with a single retry on 429/529; `count` scores are expected in the answer. */
  async function send(body: string, count: number, input: Pick<JevAsk, "deadline" | "signal" | "stillSendable">): Promise<JevResult> {
    const { signal, clear } = deadlineSignal(input.signal, input.deadline, deps.now);
    const usage: JevUsage = { calls: 0, unmeteredCalls: 0, inputTokens: 0, outputTokens: 0 };
    const failure = (reason: JevFailure, status: number | null): JevResult => ({ ok: false, reason, status, usage });
    try {
      for (let attempts = 1; ; attempts += 1) {
        if (signal.aborted) return failure("timeout", null);
        if (!input.stillSendable()) return failure("withdrawn", null);
        const result = await attempt(body, signal);
        if (result.kind === "answer") {
          const { scores, reported } = parseAnswer(result.text, count);
          book(usage, reported, body);
          return scores === null ? failure("invalid", 200) : { ok: true, scores, usage };
        }
        if (result.kind === "timeout" || result.kind === "network") {
          book(usage, null, body);
          return failure(result.kind, null);
        }
        book(usage, usageOf(result.text), body);
        const retryable = result.status === 429 || result.status === 529;
        const wait = result.retryAfter ?? DEFAULT_RETRY_MS;
        if (!retryable || attempts >= MAX_REQUESTS_PER_SCORE || deps.now() + wait >= input.deadline) return failure("http", result.status);
        try {
          await sleep(wait, signal);
        } catch {
          return failure("timeout", null);
        }
      }
    } finally {
      clear();
    }
  }

  return {
    score: (input) => send(jevRequestBody(deps.model, input.query, input.statements), input.statements.length, input),
    ask: (input) => send(jevAskBody(deps.model, input), input.items.length, input),
  };
}
