/**
 * Gemini Decision 1 (Google, Gemini Developer API v1beta) beside JEV, for measurements on synthetic
 * data only: the same `JevClient`/`JevAsker` interface, so stage c and the pre-filter run through the
 * code they run through with JEV. API form from https://aistudio.google.com/docs/decisions-api
 * (fetched 2026-11-11): `POST /v1beta/decisions` with `model`, a shared `input` and a map of up to
 * 1,000 `questions` (`noul` with optional `true_description`/`false_description`, `score` with 2–255
 * ordered levels); answers under the same keys, `noul` in 0.01–0.99, `usage.total_input_tokens`.
 *
 * The key comes from {@link KEY_PATH} only and goes into the `x-goog-api-key` header and nowhere
 * else: never into a result, an error text or a log line. Redirects are refused, so the header never
 * follows a `Location` to another host. The free tier may train on what it receives, which is why
 * nothing but the synthetic sets of `eval/` may be sent with it.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { readLimited } from "../../src/feeders/provider-http.js";
import { estimatedInputTokens, MAX_REQUEST_CHARS, RELEVANCE_QUESTION, type JevAsk, type JevAsker, type JevClient, type JevFailure, type JevInput, type JevResult, type JevUsage } from "../../src/search/rerank/jev-client.js";

export const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";
export const GEMINI_MODEL = "gemini-decision-1";

/** List price: 0.10 USD per million input tokens, output is always 0 (docs, pricing of 2026-11-11). */
export const GEMINI_NANO_USD_PER_INPUT_TOKEN = 100;

export const KEY_PATH = join(homedir(), ".config", "groundnote", "gemini-test.key");

/** Free tier of 2026-11-11 (rate-limits#gemini-decision): 200 RPM, 50,000 TPM, 10,000 RPD. */
export const FREE_TIER = { rpm: 200, tpm: 50_000, rpd: 10_000 } as const;

/** One request and a single retry on 429/503, like the JEV client. */
export const MAX_REQUESTS = 2;
export const DEFAULT_RETRY_MS = 1000;

/**
 * How stage c asks: `relevance` is the JEV text word for word (same question, same criteria), so a
 * difference is the model's; `answers` asks the stricter question of the brief ("does this text
 * answer the request?"); `score` rates four ordered levels, normalised to 0–1 for the threshold.
 */
export type Judge = "relevance" | "answers" | "score";
export const JUDGES: readonly Judge[] = ["relevance", "answers", "score"];

export const ANSWERS_QUESTION = {
  question: "Does the stored rule answer the incoming request, i.e. does it state what someone handling this request needs to know?",
  criteria: {
    true: "The rule answers the question or settles the case of the request, even if worded differently or written in another language.",
    false: "The rule does not answer the request: it is about another topic, only touches the same topic, or only shares words with it.",
  },
} as const;

export const SCORE_QUESTION = {
  question: "How well does the stored rule answer the incoming request?",
  levels: [
    "Unrelated: the rule is about a different topic or only shares a word with the request.",
    "Same topic: the rule concerns the topic of the request but does not help to answer or handle it.",
    "Partly: the rule helps to handle the request but does not settle it alone.",
    "Answers: the rule states what someone handling this request needs to know or apply.",
  ],
} as const;

/**
 * The key from {@link KEY_PATH}; throws when it is missing, not a regular file, readable by group or
 * others, or not a plausible key. The messages name the file, never its content.
 */
export function geminiKey(path = KEY_PATH): string {
  // one descriptor for check and read, so the file cannot be swapped in between; no symlink followed
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new Error(`no gemini-test.key at ${path}`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`no gemini-test.key at ${path}: not a regular file`);
    if ((stat.mode & 0o077) !== 0) throw new Error(`no gemini-test.key at ${path}: readable by group or others, chmod 600`);
    const key = readFileSync(fd, "utf8").trim();
    if (!/^[A-Za-z0-9._-]{20,200}$/.test(key)) throw new Error(`no gemini-test.key at ${path}: content is not a key`);
    return key;
  } finally {
    closeSync(fd);
  }
}

/** At most {@link MAX_REQUEST_CHARS} code points, so a surrogate pair is never split. */
function clip(text: string): string {
  const chars = Array.from(text);
  return chars.length <= MAX_REQUEST_CHARS ? text : chars.slice(0, MAX_REQUEST_CHARS).join("");
}

interface Question {
  type: "noul" | "score";
  instructions: string;
  criteria?: { true_description: string; false_description: string } | readonly string[];
}

/** The fields of a state or an item as labelled lines, e.g. `request: …`; the model never sees keys of `questions`. */
function fields(record: Readonly<Record<string, string>>): string {
  return Object.entries(record)
    .map(([key, text]) => `${key}: ${clip(text)}`)
    .join("\n");
}

/** Any JEV-style question: the state once as shared input, one question per item with the item's fields. */
export function askBody(ask: Pick<JevAsk, "question" | "criteria" | "state" | "items">): string {
  const criteria = { true_description: ask.criteria.true, false_description: ask.criteria.false };
  const questions = Object.fromEntries(
    ask.items.map((item, i): [string, Question] => {
      const own = fields(item);
      return [`q${String(i)}`, { type: "noul", instructions: own === "" ? ask.question : `${ask.question}\n\n${own}`, criteria }];
    }),
  );
  return JSON.stringify({ model: GEMINI_MODEL, input: fields(ask.state), questions });
}

/** Stage c: the request as shared input, one question per candidate statement, positional keys only. */
export function scoreBody(judge: Judge, query: string, statements: readonly string[]): string {
  if (judge === "score") {
    const questions = Object.fromEntries(statements.map((rule, i): [string, Question] => [`q${String(i)}`, { type: "score", instructions: `${SCORE_QUESTION.question}\n\nrule: ${clip(rule)}`, criteria: SCORE_QUESTION.levels }]));
    return JSON.stringify({ model: GEMINI_MODEL, input: `request: ${clip(query)}`, questions });
  }
  const text = judge === "relevance" ? RELEVANCE_QUESTION : ANSWERS_QUESTION;
  return askBody({ ...text, state: { request: query }, items: statements.map((rule) => ({ rule })) });
}

/** Score answers are the expected level index; divided by the top index they compare to a `noul`. */
const TOP_LEVEL = SCORE_QUESTION.levels.length - 1;

const Answer = z.union([
  z.object({ type: z.literal("noul"), noul: z.number().min(0).max(1) }),
  z.object({ type: z.literal("score"), score: z.number().min(0).max(TOP_LEVEL) }),
]);

const Usage = z.object({ total_input_tokens: z.number().int().min(0) });

const Reply = z.object({ answers: z.record(z.string(), Answer), usage: Usage });

type Answer = z.infer<typeof Answer>;

function valueOf(answer: Answer): number {
  return answer.type === "noul" ? answer.noul : answer.score / TOP_LEVEL;
}

/**
 * The scores of a 200 answer in question order, or null when one is missing or of another type than
 * asked (a `score` of 3 on a `noul` question would otherwise read as 1.0); usage either way.
 */
export function parseReply(text: string | null, count: number, expected: Answer["type"]): { scores: number[] | null; inputTokens: number | null } {
  if (text === null) return { scores: null, inputTokens: null };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { scores: null, inputTokens: null };
  }
  const parsed = Reply.safeParse(raw);
  if (!parsed.success) {
    const usage = z.object({ usage: Usage }).safeParse(raw);
    return { scores: null, inputTokens: usage.success ? usage.data.usage.total_input_tokens : null };
  }
  const scores: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const answer = parsed.data.answers[`q${String(i)}`];
    if (answer?.type !== expected) return { scores: null, inputTokens: parsed.data.usage.total_input_tokens };
    scores.push(valueOf(answer));
  }
  return { scores, inputTokens: parsed.data.usage.total_input_tokens };
}

/** `Retry-After` in ms (delta seconds only, which is what Google sends); null when absent. */
function retryAfterMs(header: string | null): number | null {
  return header !== null && /^\d{1,5}$/.test(header.trim()) ? Number(header.trim()) * 1000 : null;
}

export interface GeminiClientDeps {
  apiKey: string;
  judge: Judge;
  fetch: typeof fetch;
  /** Monotonic ms, the clock of `deadline`. */
  now: () => number;
  /** Told the input tokens of every request sent (estimated when unreported), for the pacer. */
  onRequest?: (inputTokens: number) => void;
  /** HTTP status of every non-2xx answer, for the report; never its body. */
  onStatus?: (status: number) => void;
}

function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function geminiClient(deps: GeminiClientDeps): JevClient & JevAsker {
  const headers = { "x-goog-api-key": deps.apiKey, "Content-Type": "application/json" };

  async function send(body: string, count: number, expected: Answer["type"], input: Pick<JevInput, "deadline" | "signal">): Promise<JevResult> {
    const timeout = AbortSignal.timeout(Math.max(1, Math.ceil(input.deadline - deps.now())));
    const signal = AbortSignal.any([input.signal, timeout]);
    // a call, not a property read: TypeScript would keep `aborted` narrowed to false after the first check
    const expired = (): boolean => signal.aborted;
    const usage: JevUsage = { calls: 0, unmeteredCalls: 0, inputTokens: 0, outputTokens: 0 };
    const book = (tokens: number | null): void => {
      usage.calls += 1;
      if (tokens === null) usage.unmeteredCalls += 1;
      const booked = tokens ?? estimatedInputTokens(body);
      usage.inputTokens += booked;
      deps.onRequest?.(booked);
    };
    const failure = (reason: JevFailure, status: number | null): JevResult => ({ ok: false, reason, status, usage });
    for (let attempt = 1; ; attempt += 1) {
      // nothing is sent past the deadline, as in the JEV client
      if (expired()) return failure("timeout", null);
      let res: Response;
      try {
        res = await deps.fetch(GEMINI_URL, { method: "POST", headers, body, signal, redirect: "error" });
      } catch {
        // the error object may carry request details; only whether the deadline passed matters
        book(null);
        return failure(expired() ? "timeout" : "network", null);
      }
      let text: string | null;
      try {
        text = await readLimited(res);
      } catch {
        book(null);
        return failure(expired() ? "timeout" : "network", null);
      }
      if (res.ok) {
        const { scores, inputTokens } = parseReply(text, count, expected);
        book(inputTokens);
        return scores === null ? failure("invalid", 200) : { ok: true, scores, usage };
      }
      deps.onStatus?.(res.status);
      book(text === null ? null : parseReply(text, 0, expected).inputTokens);
      const wait = retryAfterMs(res.headers.get("retry-after")) ?? DEFAULT_RETRY_MS;
      const retryable = res.status === 429 || res.status === 503;
      if (!retryable || attempt >= MAX_REQUESTS || deps.now() + wait >= input.deadline) return failure("http", res.status);
      if (!(await sleep(wait, signal))) return failure("timeout", null);
    }
  }

  return {
    score: (input) => send(scoreBody(deps.judge, input.query, input.statements), input.statements.length, deps.judge === "score" ? "score" : "noul", input),
    ask: (input) => send(askBody(input), input.items.length, "noul", input),
  };
}

/**
 * Keeps a run under the free tier: before a request, waits until the last minute's requests and
 * tokens leave room for `tokens` more (with a margin below the limits). Fed by `onRequest`.
 */
export class Pacer {
  readonly #sent: { at: number; tokens: number }[] = [];
  #today = 0;

  constructor(
    private readonly limits: { rpm: number; tpm: number; rpd: number } = FREE_TIER,
    private readonly margin = 0.9,
    private readonly now: () => number = () => Date.now(),
    private readonly wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  record(tokens: number): void {
    this.#sent.push({ at: this.now(), tokens });
    this.#today += 1;
  }

  /** Requests recorded so far; a run stops before the daily limit. */
  get requests(): number {
    return this.#today;
  }

  async before(tokens: number): Promise<void> {
    if (this.#today >= this.limits.rpd * this.margin) throw new Error("no further request: daily limit of the free tier reached");
    const tpm = this.limits.tpm * this.margin;
    if (tokens > tpm) throw new Error("no request may exceed the tokens per minute of the free tier");
    for (;;) {
      const cutoff = this.now() - 60_000;
      while (this.#sent.length > 0 && (this.#sent[0]?.at ?? 0) <= cutoff) this.#sent.shift();
      const used = this.#sent.reduce((s, x) => s + x.tokens, 0);
      if (used + tokens <= tpm && this.#sent.length < this.limits.rpm * this.margin) return;
      const oldest = this.#sent[0]?.at ?? this.now();
      await this.wait(Math.max(50, oldest + 60_001 - this.now()));
    }
  }
}

export function usdOf(inputTokens: number): number {
  return (inputTokens * GEMINI_NANO_USD_PER_INPUT_TOKEN) / 1e9;
}
