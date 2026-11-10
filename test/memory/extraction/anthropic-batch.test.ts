import { describe, expect, it } from "vitest";
import { ANTHROPIC_BATCHES_URL, anthropicBatchClient, BatchCallError, type BatchResult } from "../../../src/extraction/anthropic-batch.js";
import { anthropicModel } from "../../../src/extraction/anthropic.js";
import { outputSchema } from "../../../src/extraction/prompt.js";

const opus = { input_usd_per_mtok: 4, output_usd_per_mtok: 20, cache_read_usd_per_mtok: 0.2, cache_write_usd_per_mtok: 5 };
const ID = "msgbatch_013Zva2CMHLNnXjNJJKqJ2EF";
const deletedBody = JSON.stringify({ id: ID, type: "message_batch_deleted" });

interface Call {
  method: string;
  url: string;
  body: string | undefined;
  headers: Record<string, string>;
  redirect: RequestInit["redirect"];
  signal: AbortSignal | undefined;
}

/** A fake API: answers by method and path, records every call; no call leaves the process. */
function fakeApi(answer: (call: Call) => Response | Promise<Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn = ((url: string, init: RequestInit) => {
    const call = {
      method: init.method ?? "GET",
      url,
      body: init.body as string | undefined,
      headers: init.headers as Record<string, string>,
      redirect: init.redirect,
      signal: init.signal ?? undefined,
    };
    calls.push(call);
    return Promise.resolve(answer(call));
  }) as typeof fetch;
  return { fetch: fetchFn, calls };
}

function jsonl(...rows: unknown[]): string {
  return rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

/** A results body that sends `first`, then fails as a dropped connection would. */
function breakingBody(first: string): ReadableStream<Uint8Array> {
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) {
        controller.error(new TypeError("terminated"));
        return;
      }
      sent = true;
      controller.enqueue(new TextEncoder().encode(first));
    },
  });
}

const message = (text: string, usage: Record<string, number | null>): unknown => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  content: [{ type: "text", text }],
  stop_reason: "end_turn",
  usage,
});
const answerText = JSON.stringify({ nothing_found: true, entries: [], new_entities: [] });
const resultsBody = jsonl(
  // Out of order on purpose: results come back in any order (batch-processing, "Retrieving batch results").
  { custom_id: "job2_w1", result: { type: "expired" } },
  { custom_id: "job1_w1", result: { type: "succeeded", message: message(answerText, { input_tokens: 100_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 200_000, output_tokens: 10_000 }) } },
  { custom_id: "job1_w2", result: { type: "errored", error: { type: "error", error: { type: "overloaded_error", message: "Overloaded" } } } },
  { custom_id: "job3_w1", result: { type: "canceled" } },
  { custom_id: "job4_w1", result: { type: "succeeded", message: { content: "not a message", usage: { input_tokens: 1_000_000, output_tokens: 0 } } } },
);

function client(answer: (call: Call) => Response | Promise<Response>): { batch: ReturnType<typeof anthropicBatchClient>; calls: Call[] } {
  const api = fakeApi(answer);
  return { batch: anthropicBatchClient({ apiKey: "sk-batch", model: "claude-opus-5-5", fetch: api.fetch, price: opus }), calls: api.calls };
}

function succeeded(result: BatchResult | undefined): Extract<BatchResult, { type: "succeeded" }> {
  if (result?.type !== "succeeded") throw new Error(`succeeded expected, got ${JSON.stringify(result)}`);
  return result;
}

describe("anthropicBatchClient.submit", () => {
  it("sends each request with the same params bytes as the single call, under its custom_id", async () => {
    const prompts = [
      { system: "SYSTEM", user: "first window" },
      { system: "SYSTEM", user: "second window" },
    ];
    const single: string[] = [];
    const singleFetch = ((_url: string, init: RequestInit) => {
      single.push(init.body as string);
      return Promise.resolve(new Response(JSON.stringify({ content: [{ type: "text", text: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 }));
    }) as typeof fetch;
    const model = anthropicModel({ apiKey: "sk-batch", model: "claude-opus-5-5", fetch: singleFetch, price: opus });
    for (const p of prompts) await model.complete(p, { maxTokens: 900, schema: outputSchema() });

    const { batch, calls } = client(() => new Response(JSON.stringify({ id: ID, type: "message_batch", processing_status: "in_progress", expires_at: "2026-11-10T22:00:00Z" }), { status: 200 }));
    expect(await batch.submit(prompts.map((prompt, i) => ({ custom_id: `job1_w${String(i + 1)}`, prompt, maxTokens: 900 })))).toEqual({ id: ID, expires_at: "2026-11-10T22:00:00.000Z" });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe(ANTHROPIC_BATCHES_URL);
    expect(calls[0]?.body).toBe(`{"requests":[{"custom_id":"job1_w1","params":${single[0] ?? ""}},{"custom_id":"job1_w2","params":${single[1] ?? ""}}]}`);
    expect(calls[0]?.body).not.toContain('"tools"');
    expect(calls[0]?.headers["x-api-key"]).toBe("sk-batch");
  });

  it("refuses a custom_id outside the API's pattern, a repeated custom_id and an empty batch before any call", async () => {
    const { batch, calls } = client(() => new Response("{}", { status: 200 }));
    const prompt = { system: "S", user: "U" };
    await expect(batch.submit([{ custom_id: "job 1/w1", prompt, maxTokens: 1 }])).rejects.toThrow(BatchCallError);
    await expect(
      batch.submit([
        { custom_id: "job1_w1", prompt, maxTokens: 1 },
        { custom_id: "job1_w1", prompt, maxTokens: 1 },
      ]),
    ).rejects.toMatchObject({ reason: "invalid" });
    await expect(batch.submit([])).rejects.toThrow(/too-large/);
    expect(calls).toHaveLength(0);
  });

  it("throws without the key in the message on an HTTP error", async () => {
    const { batch } = client(() => new Response("{}", { status: 529 }));
    await expect(batch.submit([{ custom_id: "a", prompt: { system: "S", user: "U" }, maxTokens: 1 }])).rejects.toThrow(/^batch call failed: http 529$/);
  });
});

const ended = { id: ID, type: "message_batch", processing_status: "ended", created_at: "2026-11-09T22:00:00Z", request_counts: { processing: 0, succeeded: 1, errored: 0, canceled: 0, expired: 0 }, expires_at: "2026-11-10T22:00:00Z", ended_at: "2026-11-09T23:00:00Z", results_url: "https://example.org/x" };

describe("anthropicBatchClient.status, list and cancel", () => {
  it("reads the processing state and reports a batch the provider no longer knows", async () => {
    const { batch, calls } = client((call) => (call.url.endsWith(ID) ? new Response(JSON.stringify(ended), { status: 200 }) : new Response("{}", { status: 404 })));
    expect(await batch.status(ID)).toEqual({ id: ID, processing_status: "ended", created_at: "2026-11-09T22:00:00.000Z", request_counts: { processing: 0, succeeded: 1, errored: 0, canceled: 0, expired: 0 }, expires_at: "2026-11-10T22:00:00.000Z", ended_at: "2026-11-09T23:00:00.000Z" });
    await expect(batch.status("msgbatch_gone")).rejects.toMatchObject({ reason: "not-found" });
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["GET", `${ANTHROPIC_BATCHES_URL}/${ID}`],
      ["GET", `${ANTHROPIC_BATCHES_URL}/msgbatch_gone`],
    ]);
    await expect(batch.status("../../v1/files")).rejects.toMatchObject({ reason: "invalid" });
  });

  it("lists one page with the cursor of the page before (api/messages/batches/list)", async () => {
    const page = { data: [ended], has_more: true, first_id: ID, last_id: ID };
    const { batch, calls } = client(() => new Response(JSON.stringify(page), { status: 200 }));
    expect(await batch.list()).toEqual({ batches: [{ id: ID, processing_status: "ended", created_at: "2026-11-09T22:00:00.000Z", request_counts: { processing: 0, succeeded: 1, errored: 0, canceled: 0, expired: 0 }, expires_at: "2026-11-10T22:00:00.000Z", ended_at: "2026-11-09T23:00:00.000Z" }], has_more: true, last_id: ID });
    await batch.list({ after_id: ID, limit: 1000 });
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["GET", ANTHROPIC_BATCHES_URL],
      ["GET", `${ANTHROPIC_BATCHES_URL}?after_id=${ID}&limit=1000`],
    ]);
    await expect(batch.list({ limit: 1001 })).rejects.toMatchObject({ reason: "invalid" });
    await expect(batch.list({ after_id: "x&limit=1" })).rejects.toMatchObject({ reason: "invalid" });
    expect(calls).toHaveLength(2);
  });

  it("cancels with a POST to the batch's cancel path and returns the canceling state (api/messages/batches/cancel)", async () => {
    const { batch, calls } = client(() => new Response(JSON.stringify({ ...ended, processing_status: "canceling", ended_at: null }), { status: 200 }));
    expect(await batch.cancel(ID)).toMatchObject({ id: ID, processing_status: "canceling", ended_at: null });
    expect(calls.map((c) => [c.method, c.url])).toEqual([["POST", `${ANTHROPIC_BATCHES_URL}/${ID}/cancel`]]);
  });

  it("refuses redirects and bounds every call with a signal that also follows the caller's", async () => {
    const { batch, calls } = client((call) => {
      if (call.url.endsWith("/results")) return new Response(resultsBody, { status: 200 });
      if (call.method === "DELETE") return new Response(deletedBody, { status: 200 });
      if (call.url.startsWith(`${ANTHROPIC_BATCHES_URL}?`) || call.url === ANTHROPIC_BATCHES_URL && call.method === "GET") return new Response(JSON.stringify({ data: [], has_more: false, last_id: null }), { status: 200 });
      return new Response(JSON.stringify(call.method === "POST" && call.url === ANTHROPIC_BATCHES_URL ? { id: ID, expires_at: "2026-11-10T22:00:00Z" } : ended), { status: 200 });
    });
    const caller = new AbortController();
    await batch.submit([{ custom_id: "a", prompt: { system: "S", user: "U" }, maxTokens: 1 }], caller.signal);
    await batch.status(ID, caller.signal);
    await batch.list({}, caller.signal);
    await batch.cancel(ID, caller.signal);
    await batch.collect(ID, caller.signal);
    await batch.remove(ID);
    expect(calls).toHaveLength(7);
    expect(calls.every((c) => c.redirect === "error")).toBe(true);
    expect(calls.every((c) => c.signal instanceof AbortSignal && !c.signal.aborted)).toBe(true);
    caller.abort();
    expect(calls.slice(0, 6).every((c) => c.signal?.aborted === true)).toBe(true);
    // Without a caller's signal the call still has its own timeout.
    expect(calls[6]?.signal?.aborted).toBe(false);
  });
});

describe("anthropicBatchClient times (RFC 3339 with an offset, normalised to UTC with Z)", () => {
  const offset = { ...ended, created_at: "2026-11-10T09:58:01.5+00:00", expires_at: "2026-11-11T10:03:00.123456+00:00", ended_at: "2026-11-10T12:03:00.123456+02:00" };

  it("turns the provider's offset times with microseconds into ISO strings with Z for submit, status, list and cancel", async () => {
    const { batch } = client((call) => {
      if (call.method === "POST" && call.url === ANTHROPIC_BATCHES_URL) return new Response(JSON.stringify({ id: ID, expires_at: offset.expires_at }), { status: 200 });
      if (call.method === "GET" && call.url === ANTHROPIC_BATCHES_URL) return new Response(JSON.stringify({ data: [offset], has_more: false, last_id: ID }), { status: 200 });
      return new Response(JSON.stringify(offset), { status: 200 });
    });
    const times = { created_at: "2026-11-10T09:58:01.500Z", expires_at: "2026-11-11T10:03:00.123Z", ended_at: "2026-11-10T10:03:00.123Z" };
    expect(await batch.submit([{ custom_id: "a", prompt: { system: "S", user: "U" }, maxTokens: 1 }])).toEqual({ id: ID, expires_at: times.expires_at });
    expect(await batch.status(ID)).toMatchObject(times);
    expect((await batch.list()).batches[0]).toMatchObject(times);
    expect(await batch.cancel(ID)).toMatchObject(times);
  });

  it("refuses a time that is no RFC 3339 date-time as an invalid answer", async () => {
    for (const bad of ["x", "2026-11-10", "2026-11-10T10:03:00", "2026-13-10T10:03:00Z"]) {
      const { batch } = client(() => new Response(JSON.stringify({ ...ended, expires_at: bad }), { status: 200 }));
      await expect(batch.status(ID), bad).rejects.toMatchObject({ reason: "invalid" });
    }
  });
});

describe("anthropicBatchClient.collect", () => {
  it("reports every result by custom_id, books usage at half the list price, then deletes the batch", async () => {
    const { batch, calls } = client((call) => (call.method === "DELETE" ? new Response(deletedBody, { status: 200 }) : new Response(resultsBody, { status: 200 })));
    const { results, unattributed, deleted } = await batch.collect(ID);

    expect(results.get("job2_w1")).toEqual({ type: "expired" });
    expect(results.get("job1_w2")).toEqual({ type: "errored", error: "overloaded_error" });
    expect(results.get("job3_w1")).toEqual({ type: "canceled" });
    // A paid success without the answer's shape keeps its usage for the cap: half of 1 000 000 × 4 per million.
    expect(results.get("job4_w1")).toMatchObject({ type: "errored", error: "invalid-answer", usage: { input_tokens: 1_000_000, cost_usd: 2 } });
    const ok = succeeded(results.get("job1_w1"));
    expect(ok.text).toBe('{"nothing_found":true}');
    expect(ok.usage).toMatchObject({ input_tokens: 1_300_000, output_tokens: 10_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 200_000 });
    // Half of 100 000 × 4 + 1 000 000 × 0.2 + 200 000 × 5 + 10 000 × 20 per million (1.8 at standard rates).
    expect(ok.usage.cost_usd).toBeCloseTo(0.9, 10);
    expect(unattributed).toBe(0);

    expect(deleted).toBe(true);
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["GET", `${ANTHROPIC_BATCHES_URL}/${ID}/results`],
      ["DELETE", `${ANTHROPIC_BATCHES_URL}/${ID}`],
    ]);
    expect(calls.every((c) => c.headers["x-api-key"] === "sk-batch")).toBe(true);
  });

  it("deletes nothing when the stream breaks midway, so the next collect reads the results whole and deletes then", async () => {
    let reads = 0;
    const { batch, calls } = client((call) => {
      if (call.method === "DELETE") return new Response(deletedBody, { status: 200 });
      reads += 1;
      return reads === 1 ? new Response(breakingBody(jsonl({ custom_id: "job2_w1", result: { type: "expired" } })), { status: 200 }) : new Response(resultsBody, { status: 200 });
    });

    await expect(batch.collect(ID)).rejects.toThrow("terminated");
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);

    const again = await batch.collect(ID);
    expect(again.results.size).toBe(5);
    expect(again.deleted).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET", "DELETE"]);
  });

  it("deletes nothing when the results answer an HTTP error or 404", async () => {
    for (const status of [500, 404]) {
      const { batch, calls } = client((call) => (call.method === "DELETE" ? new Response(deletedBody, { status: 200 }) : new Response("{}", { status })));
      await expect(batch.collect(ID)).rejects.toMatchObject({ reason: status === 404 ? "not-found" : "http", status });
      expect(calls.map((c) => c.method)).toEqual(["GET"]);
    }
  });

  it("turns each unreadable line into its own result, reads the rest and deletes the batch", async () => {
    const tooLong = JSON.stringify({ custom_id: "job6_w1", result: { type: "succeeded", message: message("x".repeat(3 * 1024 * 1024), { input_tokens: 1, output_tokens: 1 }) } });
    const body =
      "{not json\n" +
      JSON.stringify({ custom_id: "job5_w1", result: { type: "unknown-type" } }) +
      "\n" +
      JSON.stringify({ custom_id: "__proto__", result: { type: "expired" } }) +
      "\n" +
      tooLong +
      "\n" +
      jsonl({ custom_id: "job2_w1", result: { type: "expired" } }, { custom_id: "job2_w1", result: { type: "canceled" } });
    const { batch, calls } = client((call) => (call.method === "DELETE" ? new Response(deletedBody, { status: 200 }) : new Response(body, { status: 200 })));
    const { results, unattributed, deleted } = await batch.collect(ID);
    expect([...results.entries()]).toEqual([
      ["job5_w1", { type: "errored", error: "unreadable" }],
      // `__proto__` fits the API's id pattern; as a key of a Map it is an id like any other.
      ["__proto__", { type: "expired" }],
      ["job6_w1", { type: "errored", error: "unreadable" }],
      ["job2_w1", { type: "expired" }],
    ]);
    expect(Object.prototype).not.toHaveProperty("type");
    // No JSON, and the repeated job2_w1.
    expect(unattributed).toBe(2);
    expect(deleted).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(["GET", "DELETE"]);
  });

  it("sums the paid usage of the lines that reach no job, without an id or repeating one", async () => {
    const paid = { type: "succeeded", message: message(answerText, { input_tokens: 1000, output_tokens: 100 }) };
    const body = jsonl({ result: paid }, { custom_id: "job1_w1", result: paid }, { custom_id: "job1_w1", result: paid }, { custom_id: "job2_w1", result: { type: "expired" } });
    const { batch } = client((call) => (call.method === "DELETE" ? new Response(deletedBody, { status: 200 }) : new Response(body, { status: 200 })));
    const { unattributed, unattributed_usage: usage } = await batch.collect(ID);
    expect(unattributed).toBe(2);
    expect(usage).toMatchObject({ input_tokens: 2000, output_tokens: 200 });
    expect(usage?.cost_usd).toBeCloseTo((2 * 0.5 * (1000 * 4 + 100 * 20)) / 1_000_000, 10);
  });

  it("reads a line nested 10 000 deep as unreadable with its paid usage, next to a valid line", async () => {
    // Security review PoC: an answer deep enough to overflow the stack in `answerText`.
    const depth = 10_000;
    const deep = JSON.stringify({ nothing_found: false, entries: [{ details: "[".repeat(depth) + "]".repeat(depth) }], new_entities: [] });
    const nested = "[".repeat(depth) + "]".repeat(depth);
    const body =
      jsonl(
        { custom_id: "job-a", result: { type: "succeeded", message: message(answerText, { input_tokens: 10, output_tokens: 2 }) } },
        { custom_id: "job-b", result: { type: "succeeded", message: message(deep, { input_tokens: 1_000_000, output_tokens: 0 }) } },
      ) + `{"custom_id":"job-c","result":{"type":"succeeded","message":{"content":[{"type":"text","text":"{}"}],"usage":{"input_tokens":1,"output_tokens":1}},"x":${nested}}}\n`;
    const { batch, calls } = client((call) => (call.method === "DELETE" ? new Response(deletedBody, { status: 200 }) : new Response(body, { status: 200 })));
    const { results, deleted } = await batch.collect(ID);
    expect(succeeded(results.get("job-a")).text).toBe('{"nothing_found":true}');
    expect(results.get("job-b")).toMatchObject({ type: "errored", error: "unreadable", usage: { input_tokens: 1_000_000, cost_usd: 2 } });
    expect(results.get("job-c")?.type).toBe("succeeded");
    expect(deleted).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(["GET", "DELETE"]);
  });

  it("returns the read results with deleted false when the DELETE fails or its fetch rejects, and remove repeats it", async () => {
    let deletes = 0;
    const { batch, calls } = client((call) => {
      if (call.method !== "DELETE") return new Response(resultsBody, { status: 200 });
      deletes += 1;
      if (deletes === 2) return Promise.reject(new TypeError("fetch failed"));
      return new Response("{}", { status: deletes === 1 ? 500 : 200 });
    });
    for (let i = 0; i < 2; i++) {
      const { results, deleted } = await batch.collect(ID);
      expect(results.size).toBe(5);
      expect(deleted).toBe(false);
    }
    await batch.remove(ID);
    expect(calls.map((c) => c.method)).toEqual(["GET", "DELETE", "GET", "DELETE", "DELETE"]);
  });

  it("counts a batch the provider no longer knows as deleted, also within collect", async () => {
    const { batch } = client((call) => (call.method === "DELETE" ? new Response("{}", { status: 404 }) : new Response(resultsBody, { status: 200 })));
    await expect(batch.remove(ID)).resolves.toBeUndefined();
    expect((await batch.collect(ID)).deleted).toBe(true);
  });

  it("takes null cache fields as no cached input (api/messages/create, usage: number or null)", async () => {
    const body = jsonl({ custom_id: "job1_w1", result: { type: "succeeded", message: message(answerText, { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: null, cache_creation_input_tokens: null }) } });
    const { batch } = client((call) => (call.method === "DELETE" ? new Response(deletedBody, { status: 200 }) : new Response(body, { status: 200 })));
    expect(succeeded((await batch.collect(ID)).results.get("job1_w1")).usage).toEqual({
      input_tokens: 1_000_000,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      cost_usd: 2,
    });
  });
});
