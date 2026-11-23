import { performance } from "node:perf_hooks";
import { describe, expect, it, vi } from "vitest";
import { estimatedInputTokens, JEV_URL, jevClient, MAX_ANSWER_BYTES, MAX_REQUEST_CHARS, type JevResult, type JevUsage } from "../../../src/search/rerank/jev-client.js";
import { API_KEY, answerWith, FakeJev, type Reply } from "./fake-jev.js";

const now = (): number => performance.now();
const OK = answerWith((rule) => (rule.includes("hooks") ? 0.91 : 0.1));

/** `n` requests without usage, each booked at the estimate of the (identical) request body. */
function unmetered(jev: FakeJev, n: number, metered = { input: 0, output: 0, calls: 0 }): JevUsage {
  const each = estimatedInputTokens(jev.calls[0]?.body ?? "");
  return { calls: n + metered.calls, unmeteredCalls: n, inputTokens: n * each + metered.input, outputTokens: metered.output };
}

async function score(script: readonly (Reply | ((body: string) => Reply))[], timeoutMs = 1000, clock: () => number = now): Promise<{ result: JevResult; jev: FakeJev }> {
  const jev = new FakeJev(script);
  const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: clock });
  const result = await client.score({
    query: "Which hooks are in stock?",
    statements: ["Black hooks are out of stock until May.", "Parking is behind the hall."],
    deadline: clock() + timeoutMs,
    signal: new AbortController().signal,
    stillSendable: () => true,
  });
  return { result, jev };
}

describe("jevClient (stages-b-c.md §4, §7)", () => {
  it("sends one request: model, the query as state.request, positional ids, statements only, the measured criteria", async () => {
    const { result, jev } = await score([OK]);
    expect(result).toEqual({ ok: true, scores: [0.91, 0.1], usage: { calls: 1, unmeteredCalls: 0, inputTokens: 1200, outputTokens: 50 } });
    expect(jev.calls).toHaveLength(1);
    const call = jev.calls[0];
    expect(call?.url).toBe(JEV_URL);
    expect(call?.headers).toEqual({ Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" });
    expect(JSON.parse(call?.body ?? "")).toMatchInlineSnapshot(`
      {
        "model": "jev-1.14.0",
        "questions": {
          "0": {
            "criteria": {
              "false": "The rule is about a different topic, or only shares a word that has a different meaning in the request.",
              "true": "The rule concerns the same topic, object or process the request is about and helps to answer or handle it, even if it is worded differently or written in another language.",
            },
            "instructions": {
              "question": "Is the stored rule relevant to the incoming request, i.e. would someone handling this request need to know or apply this rule?",
              "rule": "Black hooks are out of stock until May.",
            },
            "type": "noul",
          },
          "1": {
            "criteria": {
              "false": "The rule is about a different topic, or only shares a word that has a different meaning in the request.",
              "true": "The rule concerns the same topic, object or process the request is about and helps to answer or handle it, even if it is worded differently or written in another language.",
            },
            "instructions": {
              "question": "Is the stored rule relevant to the incoming request, i.e. would someone handling this request need to know or apply this rule?",
              "rule": "Parking is behind the hall.",
            },
            "type": "noul",
          },
        },
        "state": {
          "request": "Which hooks are in stock?",
        },
      }
    `);
  });

  it("retries once on 429 within the deadline", async () => {
    const { result, jev } = await score([{ kind: "text", status: 429, body: "", headers: { "Retry-After": "0" } }, OK]);
    expect(result).toMatchObject({ ok: true, usage: unmetered(jev, 1, { calls: 1, input: 1200, output: 50 }) });
    expect(jev.calls).toHaveLength(2);
  });

  it("retries once on 529 after the default wait of 200 ms", async () => {
    const started = now();
    const { result, jev } = await score([{ kind: "text", status: 529, body: "overloaded" }, OK]);
    expect(result).toMatchObject({ ok: true, usage: { calls: 2, unmeteredCalls: 1 } });
    expect(jev.calls).toHaveLength(2);
    expect(now() - started).toBeGreaterThanOrEqual(190);
  });

  it("asks stillSendable before each request: a no after the 429 sends no retry, a no before the first sends nothing (D471)", async () => {
    let sendable = true;
    const jev = new FakeJev([
      () => {
        // the erasure commits while the provider answers 429, so before the retry
        sendable = false;
        return { kind: "text", status: 429, body: "", headers: { "Retry-After": "0" } };
      },
      OK,
    ]);
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now });
    const ask = { question: "q", criteria: { true: "yes", false: "no" }, state: { source: "Erfundener Text." }, items: [{ statement: "s" }], deadline: now() + 1000, signal: new AbortController().signal };
    const retried = await client.ask({ ...ask, stillSendable: () => sendable });
    expect(retried).toEqual({ ok: false, reason: "withdrawn", status: null, usage: unmetered(jev, 1) });
    expect(jev.calls).toHaveLength(1);
    const none = new FakeJev([OK]);
    const never = await jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: none.fetch, now }).ask({ ...ask, stillSendable: () => false });
    expect(never).toEqual({ ok: false, reason: "withdrawn", status: null, usage: { calls: 0, unmeteredCalls: 0, inputTokens: 0, outputTokens: 0 } });
    expect(none.calls).toHaveLength(0);
  });

  it("fails after a second 429 (one retry only)", async () => {
    const busy: Reply = { kind: "text", status: 429, body: "", headers: { "Retry-After": "0" } };
    const { result, jev } = await score([busy, busy, OK]);
    expect(result).toEqual({ ok: false, reason: "http", status: 429, usage: unmetered(jev, 2) });
    expect(jev.calls).toHaveLength(2);
  });

  it("does not retry when Retry-After does not fit before the deadline", async () => {
    const { result, jev } = await score([{ kind: "text", status: 429, body: "", headers: { "Retry-After": "5" } }, OK]);
    expect(result).toMatchObject({ ok: false, reason: "http", status: 429, usage: unmetered(jev, 1) });
    expect(jev.calls).toHaveLength(1);
  });

  it("does not retry other statuses", async () => {
    const { result, jev } = await score([{ kind: "text", status: 500, body: "boom" }, OK]);
    expect(result).toEqual({ ok: false, reason: "http", status: 500, usage: unmetered(jev, 1) });
    expect(jev.calls).toHaveLength(1);
  });

  it("gives up at the deadline without a retry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let answered = false;
      const pending = score([{ kind: "hang" }, OK], 60, () => 0).finally(() => {
        answered = true;
      });
      await vi.advanceTimersByTimeAsync(59);
      expect(answered).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(answered).toBe(true);
      const { result, jev } = await pending;
      expect(result).toEqual({ ok: false, reason: "timeout", status: null, usage: unmetered(jev, 1) });
      expect(jev.calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a network error without its message and without a retry", async () => {
    const { result, jev } = await score([{ kind: "throw", error: new TypeError(`fetch failed for ${API_KEY}`) }, OK]);
    expect(result).toEqual({ ok: false, reason: "network", status: null, usage: unmetered(jev, 1) });
    expect(jev.calls).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(API_KEY);
  });

  it("rejects a body that is not JSON", async () => {
    const { result, jev } = await score([{ kind: "text", status: 200, body: "<html>" }]);
    expect(result).toEqual({ ok: false, reason: "invalid", status: 200, usage: unmetered(jev, 1) });
  });

  it("rejects a missing or out-of-range answer but keeps the reported usage", async () => {
    const usage = { input_tokens: 900, output_tokens: 20 };
    const missing = await score([{ kind: "json", body: { answers: { "0": { type: "noul", noul: 0.8 } }, usage } }]);
    expect(missing.result).toEqual({ ok: false, reason: "invalid", status: 200, usage: { calls: 1, unmeteredCalls: 0, inputTokens: 900, outputTokens: 20 } });
    const range = await score([{ kind: "json", body: { answers: { "0": { noul: 0.8 }, "1": { noul: 1.4 } }, usage } }]);
    expect(range.result).toMatchObject({ ok: false, reason: "invalid", usage: { inputTokens: 900 } });
    const noUsage = await score([{ kind: "json", body: { answers: { "0": { noul: 0.8 }, "1": { noul: 0.2 } } } }]);
    expect(noUsage.result).toEqual({ ok: false, reason: "invalid", status: 200, usage: unmetered(noUsage.jev, 1) });
  });

  it("estimates an unmetered request at a quarter token per body character, rounded up", () => {
    expect(estimatedInputTokens("")).toBe(0);
    expect(estimatedInputTokens("abcd")).toBe(1);
    expect(estimatedInputTokens("abcde")).toBe(2);
  });

  it("sends at most 4000 characters of the request and never splits a surrogate pair", async () => {
    const jev = new FakeJev([OK]);
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now });
    const query = `${"a".repeat(MAX_REQUEST_CHARS - 1)}😀${"b".repeat(100)}`;
    await client.score({ query, statements: ["x"], deadline: now() + 1000, signal: new AbortController().signal, stillSendable: () => true });
    const sent = (JSON.parse(jev.calls[0]?.body ?? "") as { state: { request: string } }).state.request;
    expect(Array.from(sent)).toHaveLength(MAX_REQUEST_CHARS);
    expect(sent.endsWith("😀")).toBe(true);
  });

  it("an answer body over 1 MiB is invalid, declared or streamed", async () => {
    const big = "x".repeat(MAX_ANSWER_BYTES + 1);
    const declared = await score([{ kind: "text", status: 200, body: big }]);
    expect(declared.result).toMatchObject({ ok: false, reason: "invalid", status: 200, usage: { calls: 1, unmeteredCalls: 1 } });
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64 * 1024).fill(120));
      },
    });
    const endless = (): Promise<Response> => Promise.resolve(new Response(stream, { status: 200 }));
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: endless, now });
    const result = await client.score({ query: "q", statements: ["x"], deadline: now() + 5000, signal: new AbortController().signal, stillSendable: () => true });
    expect(result).toMatchObject({ ok: false, reason: "invalid", status: 200 });
  });
});
