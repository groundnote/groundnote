import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { askBody, GEMINI_MODEL, GEMINI_URL, geminiClient, geminiKey, Pacer, parseReply, SCORE_QUESTION, scoreBody, type Judge } from "../../eval/gemini/decisions.js";
import { estimatedInputTokens, MAX_REQUEST_CHARS, RELEVANCE_QUESTION, type JevResult } from "../../src/search/rerank/jev-client.js";

/** Invented, in the shape of a Gemini API key; never a real one. */
const KEY = "AQ.Ab1_cd-EFgh2IJ3kl_MN4op-QR5stUV6wx";

const QUERY = "Which hooks are in stock?";
const RULES = ["Black hooks are out of stock until May.", "Parking is behind the hall."];

interface Body {
  model: string;
  input: string;
  questions: Record<string, { type: string; instructions: string; criteria: unknown }>;
}

const parse = (body: string): Body => JSON.parse(body) as Body;

type Reply =
  | { kind: "json"; status?: number; body: unknown; headers?: Record<string, string> }
  | { kind: "text"; status: number; body: string; headers?: Record<string, string> }
  | { kind: "throw"; error: Error }
  | { kind: "hang" };

interface Call {
  url: string;
  init: RequestInit;
  body: string;
  at: number;
}

/** Scripted Decisions API: no network, every call with its full `init` recorded. */
function fakeGemini(script: readonly Reply[]): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fake = (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init: init ?? {}, body: typeof init?.body === "string" ? init.body : "", at: performance.now() });
    const reply = script[calls.length - 1];
    if (reply === undefined) return Promise.reject(new Error("unexpected extra call"));
    switch (reply.kind) {
      case "json":
        return Promise.resolve(new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: reply.headers ?? {} }));
      case "text":
        return Promise.resolve(new Response(reply.body, { status: reply.status, headers: reply.headers ?? {} }));
      case "throw":
        return Promise.reject(reply.error);
      case "hang":
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"));
          });
        });
    }
  };
  return { fetch: fake, calls };
}

const OK: Reply = { kind: "json", body: { answers: { q0: { type: "noul", noul: 0.91 }, q1: { type: "noul", noul: 0.04 } }, usage: { total_input_tokens: 321 } } };

async function run(script: readonly Reply[], opts: { timeoutMs?: number; judge?: Judge } = {}) {
  const gemini = fakeGemini(script);
  const requests: number[] = [];
  const statuses: number[] = [];
  const now = (): number => performance.now();
  const client = geminiClient({ apiKey: KEY, judge: opts.judge ?? "relevance", fetch: gemini.fetch, now, onRequest: (t) => requests.push(t), onStatus: (s) => statuses.push(s) });
  const result: JevResult = await client.score({ query: QUERY, statements: RULES, deadline: now() + (opts.timeoutMs ?? 5000), signal: new AbortController().signal, stillSendable: () => true });
  return { result, calls: gemini.calls, requests, statuses };
}

describe("scoreBody and askBody", () => {
  it("relevance: the request only in input, positional keys, one question per rule with the JEV text word for word", () => {
    const body = parse(scoreBody("relevance", QUERY, RULES));
    expect(body.model).toBe(GEMINI_MODEL);
    expect(body.input).toBe(`request: ${QUERY}`);
    expect(Object.keys(body.questions)).toEqual(["q0", "q1"]);
    expect(JSON.stringify(body.questions)).not.toContain(QUERY);
    const criteria = { true_description: RELEVANCE_QUESTION.criteria.true, false_description: RELEVANCE_QUESTION.criteria.false };
    expect(body.questions.q0).toEqual({ type: "noul", instructions: `${RELEVANCE_QUESTION.question}\n\nrule: ${RULES[0] ?? ""}`, criteria });
    expect(body.questions.q1).toEqual({ type: "noul", instructions: `${RELEVANCE_QUESTION.question}\n\nrule: ${RULES[1] ?? ""}`, criteria });
  });

  it("score: type score with the four ordered levels", () => {
    const body = parse(scoreBody("score", QUERY, RULES));
    expect(body.input).toBe(`request: ${QUERY}`);
    expect(Object.keys(body.questions)).toEqual(["q0", "q1"]);
    expect(SCORE_QUESTION.levels).toHaveLength(4);
    expect(body.questions.q1).toEqual({ type: "score", instructions: `${SCORE_QUESTION.question}\n\nrule: ${RULES[1] ?? ""}`, criteria: [...SCORE_QUESTION.levels] });
  });

  it("clips the request and every rule to MAX_REQUEST_CHARS code points without splitting a surrogate pair", () => {
    const long = "x".repeat(MAX_REQUEST_CHARS + 500);
    const emoji = "\u{1F527}".repeat(MAX_REQUEST_CHARS + 1);
    for (const judge of ["relevance", "score"] as const) {
      const body = parse(scoreBody(judge, long, [emoji]));
      expect(body.input).toBe(`request: ${"x".repeat(MAX_REQUEST_CHARS)}`);
      expect(body.questions.q0?.instructions.endsWith(`rule: ${"\u{1F527}".repeat(MAX_REQUEST_CHARS)}`)).toBe(true);
    }
  });

  it("askBody: the state once as input, the item's fields under the question, criteria renamed", () => {
    const body = parse(askBody({ question: "Is it settled?", criteria: { true: "yes", false: "no" }, state: { request: "r", answer: "a" }, items: [{ quote: "c1" }, {}] }));
    expect(body.input).toBe("request: r\nanswer: a");
    expect(body.questions).toEqual({
      q0: { type: "noul", instructions: "Is it settled?\n\nquote: c1", criteria: { true_description: "yes", false_description: "no" } },
      q1: { type: "noul", instructions: "Is it settled?", criteria: { true_description: "yes", false_description: "no" } },
    });
  });
});

describe("parseReply", () => {
  it("returns the noul values in question order, whatever order the keys come in", () => {
    const text = JSON.stringify({ answers: { q1: { type: "noul", noul: 0.04 }, q0: { type: "noul", noul: 0.91 } }, usage: { total_input_tokens: 12 } });
    expect(parseReply(text, 2, "noul")).toEqual({ scores: [0.91, 0.04], inputTokens: 12 });
  });

  it("normalises score levels to 0–1 by the top level 3", () => {
    const text = JSON.stringify({ answers: { q0: { type: "score", score: 0 }, q1: { type: "score", score: 2 }, q2: { type: "score", score: 3 } }, usage: { total_input_tokens: 5 } });
    expect(parseReply(text, 3, "score")).toEqual({ scores: [0, 2 / 3, 1], inputTokens: 5 });
  });

  it("refuses a score past the top level instead of reading it as the top", () => {
    const text = JSON.stringify({ answers: { q0: { type: "score", score: 7 }, q1: { type: "score", score: 0 } }, usage: { total_input_tokens: 1 } });
    expect(parseReply(text, 2, "score")).toEqual({ scores: null, inputTokens: 1 });
  });

  it("refuses an answer of another type than asked", () => {
    const text = JSON.stringify({ answers: { q0: { type: "score", score: 3 } }, usage: { total_input_tokens: 4 } });
    expect(parseReply(text, 1, "noul")).toEqual({ scores: null, inputTokens: 4 });
  });

  it("gives null scores with the token count when an answer is missing", () => {
    const text = JSON.stringify({ answers: { q0: { type: "noul", noul: 0.5 } }, usage: { total_input_tokens: 77 } });
    expect(parseReply(text, 2, "noul")).toEqual({ scores: null, inputTokens: 77 });
  });

  it("gives null for broken JSON, no body and a reply without usage", () => {
    expect(parseReply("{not json", 1, "noul")).toEqual({ scores: null, inputTokens: null });
    expect(parseReply(null, 1, "noul")).toEqual({ scores: null, inputTokens: null });
    expect(parseReply(JSON.stringify({ answers: { q0: { type: "noul", noul: 0.5 } } }), 1, "noul")).toEqual({ scores: null, inputTokens: null });
  });
});

describe("geminiClient", () => {
  it("sends nothing when the caller's signal has already aborted", async () => {
    const gemini = fakeGemini([OK]);
    const client = geminiClient({ apiKey: KEY, judge: "relevance", fetch: gemini.fetch, now: () => performance.now() });
    const controller = new AbortController();
    controller.abort();
    const result = await client.score({ query: QUERY, statements: RULES, deadline: performance.now() + 5000, signal: controller.signal, stillSendable: () => true });
    expect(result).toMatchObject({ ok: false, reason: "timeout" });
    expect(gemini.calls).toHaveLength(0);
  });

  it("posts to GEMINI_URL with the key in x-goog-api-key only, refuses redirects and books the reported usage", async () => {
    const { result, calls, requests, statuses } = await run([OK]);
    expect(result).toEqual({ ok: true, scores: [0.91, 0.04], usage: { calls: 1, unmeteredCalls: 0, inputTokens: 321, outputTokens: 0 } });
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.url).toBe(GEMINI_URL);
    expect(call?.init.method).toBe("POST");
    expect(call?.init.redirect).toBe("error");
    expect(call?.init.headers).toEqual({ "x-goog-api-key": KEY, "Content-Type": "application/json" });
    expect(call?.body).toBe(scoreBody("relevance", QUERY, RULES));
    expect(call?.body).not.toContain(KEY);
    expect(requests).toEqual([321]);
    expect(statuses).toEqual([]);
  });

  it("retries exactly once on 429 and on 503", async () => {
    for (const status of [429, 503]) {
      const { result, calls, requests, statuses } = await run([{ kind: "text", status, body: "", headers: { "Retry-After": "0" } }, OK]);
      expect(result).toMatchObject({ ok: true, usage: { calls: 2, unmeteredCalls: 1 } });
      expect(calls).toHaveLength(2);
      expect(statuses).toEqual([status]);
      expect(requests).toEqual([estimatedInputTokens(calls[0]?.body ?? ""), 321]);
    }
    const twice = await run([{ kind: "text", status: 429, body: "", headers: { "Retry-After": "0" } }, { kind: "text", status: 429, body: "", headers: { "Retry-After": "0" } }, OK]);
    expect(twice.result).toMatchObject({ ok: false, reason: "http", status: 429, usage: { calls: 2, unmeteredCalls: 2 } });
    expect(twice.calls).toHaveLength(2);
  });

  it("waits the Retry-After seconds before the retry", async () => {
    const { result, calls } = await run([{ kind: "text", status: 429, body: "", headers: { "Retry-After": "1" } }, OK]);
    expect(result.ok).toBe(true);
    expect((calls[1]?.at ?? 0) - (calls[0]?.at ?? 0)).toBeGreaterThanOrEqual(950);
  });

  it("does not retry when Retry-After or the default wait would pass the deadline", async () => {
    const late = await run([{ kind: "text", status: 429, body: "", headers: { "Retry-After": "30" } }, OK], { timeoutMs: 5000 });
    expect(late.result).toMatchObject({ ok: false, reason: "http", status: 429 });
    expect(late.calls).toHaveLength(1);
    const noHeader = await run([{ kind: "text", status: 503, body: "" }, OK], { timeoutMs: 300 });
    expect(noHeader.result).toMatchObject({ ok: false, reason: "http", status: 503 });
    expect(noHeader.calls).toHaveLength(1);
  });

  it("does not retry on 400 and books the error body's usage when it has one", async () => {
    const { result, calls, statuses, requests } = await run([{ kind: "json", status: 400, body: { error: { code: 400 }, usage: { total_input_tokens: 9 } } }, OK]);
    expect(result).toEqual({ ok: false, reason: "http", status: 400, usage: { calls: 1, unmeteredCalls: 0, inputTokens: 9, outputTokens: 0 } });
    expect(calls).toHaveLength(1);
    expect(statuses).toEqual([400]);
    expect(requests).toEqual([9]);
  });

  it("books an unmetered estimate and fails invalid when a 200 has no usable answers", async () => {
    const { result, calls, requests } = await run([{ kind: "json", body: { answers: { q0: { type: "noul", noul: 0.5 } } } }]);
    const estimate = estimatedInputTokens(calls[0]?.body ?? "");
    expect(result).toEqual({ ok: false, reason: "invalid", status: 200, usage: { calls: 1, unmeteredCalls: 1, inputTokens: estimate, outputTokens: 0 } });
    expect(requests).toEqual([estimate]);
  });

  it("maps a thrown fetch to network and a passed deadline to timeout, without the key in the result", async () => {
    const network = await run([{ kind: "throw", error: new TypeError(`fetch failed for x-goog-api-key ${KEY}`) }]);
    expect(network.result).toMatchObject({ ok: false, reason: "network", status: null, usage: { calls: 1, unmeteredCalls: 1 } });
    expect(JSON.stringify(network.result)).not.toContain(KEY);
    const timeout = await run([{ kind: "hang" }], { timeoutMs: 30 });
    expect(timeout.result).toMatchObject({ ok: false, reason: "timeout", status: null, usage: { calls: 1, unmeteredCalls: 1 } });
    expect(JSON.stringify(timeout.result)).not.toContain(KEY);
  });

  it("never puts the key into a failure, whatever the provider echoes", async () => {
    const echo = `{"error":{"message":"bad key ${KEY}"}}`;
    const replies: Reply[] = [
      { kind: "text", status: 401, body: echo },
      { kind: "text", status: 403, body: echo },
      { kind: "text", status: 500, body: echo },
      { kind: "json", body: { answers: {}, note: KEY, usage: { total_input_tokens: 1 } } },
    ];
    for (const reply of replies) {
      const { result } = await run([reply]);
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain(KEY);
    }
  });
});

describe("geminiKey", () => {
  let dir: string | null = null;
  const fresh = (): string => {
    dir = mkdtempSync(join(tmpdir(), "gemini-key-"));
    return dir;
  };
  afterEach(() => {
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  function keyFile(content: string, mode: number): string {
    const path = join(fresh(), "gemini-test.key");
    writeFileSync(path, content);
    chmodSync(path, mode);
    return path;
  }

  function messageOf(path: string): string {
    try {
      geminiKey(path);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    throw new Error("geminiKey accepted the file");
  }

  it("reads a valid key with mode 0600 and trims the newline", () => {
    expect(geminiKey(keyFile(`${KEY}\n`, 0o600))).toBe(KEY);
  });

  it("refuses a missing file", () => {
    const path = join(fresh(), "gemini-test.key");
    expect(messageOf(path)).toBe(`no gemini-test.key at ${path}`);
  });

  it("refuses a directory", () => {
    const path = join(fresh(), "gemini-test.key");
    mkdirSync(path);
    expect(messageOf(path)).toMatch(/not a regular file/);
  });

  it("refuses a symlink, even to a valid key file", () => {
    const target = keyFile(KEY, 0o600);
    const link = join(dirname(target), "link.key");
    symlinkSync(target, link);
    expect(messageOf(link)).toBe(`no gemini-test.key at ${link}`);
  });

  it("refuses mode 0644 and 0640 without naming the content", () => {
    for (const mode of [0o644, 0o640]) {
      const message = messageOf(keyFile(KEY, mode));
      expect(message).toMatch(/readable by group or others/);
      expect(message).not.toContain(KEY);
    }
  });

  it("refuses content that is not a key without naming it", () => {
    const content = "my secret phrase: Ab1 cd!";
    const message = messageOf(keyFile(content, 0o600));
    expect(message).toMatch(/content is not a key/);
    expect(message).not.toContain(content);
    expect(message).not.toContain("secret");
  });
});

describe("Pacer", () => {
  const LIMITS = { rpm: 200, tpm: 50_000, rpd: 10 };

  function paced(limits = LIMITS) {
    let t = 1_000_000;
    const waits: number[] = [];
    const pacer = new Pacer(limits, 0.9, () => t, async (ms) => {
      waits.push(ms);
      t += ms;
      await Promise.resolve();
    });
    return { pacer, waits, now: () => t };
  }

  it("lets requests through up to 90 % of the tokens per minute", async () => {
    const { pacer, waits } = paced();
    pacer.record(40_000);
    await pacer.before(5_000);
    expect(waits).toEqual([]);
  });

  it("waits when the minute's tokens are used up and lets the request through after 60 s", async () => {
    const { pacer, waits, now } = paced();
    const start = now();
    pacer.record(40_000);
    await pacer.before(5_001);
    expect(waits).toHaveLength(1);
    expect(now() - start).toBeGreaterThanOrEqual(60_000);
    expect(now() - start).toBeLessThan(61_000);
  });

  it("throws at 90 % of the daily limit", async () => {
    const { pacer } = paced();
    for (let i = 0; i < 8; i += 1) pacer.record(1);
    await expect(pacer.before(1)).resolves.toBeUndefined();
    pacer.record(1);
    expect(pacer.requests).toBe(9);
    await expect(pacer.before(1)).rejects.toThrow(/daily limit/);
  });

  it("throws for a single request over 90 % of the tokens per minute", async () => {
    const { pacer, waits } = paced();
    await expect(pacer.before(45_000)).resolves.toBeUndefined();
    await expect(pacer.before(45_001)).rejects.toThrow(/tokens per minute/);
    expect(waits).toEqual([]);
  });
});
