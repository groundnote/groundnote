import { describe, expect, it } from "vitest";
import { ANTHROPIC_BATCHES_URL, anthropicBatchClient, BatchCallError, type BatchResult } from "../../../src/extraction/anthropic-batch.js";
import { anthropicModel } from "../../../src/extraction/anthropic.js";
import { outputSchema } from "../../../src/extraction/prompt.js";

const opus = { input_usd_per_mtok: 4, output_usd_per_mtok: 20, cache_read_usd_per_mtok: 0.2, cache_write_usd_per_mtok: 5 };
const ID = "msgbatch_013Zva2CMHLNnXjNJJKqJ2EF";

interface Call {
  method: string;
  url: string;
  body: string | undefined;
  headers: Record<string, string>;
}

/** A fake API: answers by method and path, records every call; no call leaves the process. */
function fakeApi(answer: (call: Call) => Response): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn = ((url: string, init: RequestInit) => {
    const call = { method: init.method ?? "GET", url, body: init.body as string | undefined, headers: init.headers as Record<string, string> };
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

const message = (text: string, usage: Record<string, number>): unknown => ({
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
  { custom_id: "job4_w1", result: { type: "succeeded", message: { content: "not a message" } } },
);

function client(answer: (call: Call) => Response): { batch: ReturnType<typeof anthropicBatchClient>; calls: Call[] } {
  const api = fakeApi(answer);
  return { batch: anthropicBatchClient({ apiKey: "sk-batch", model: "claude-opus-5-5", fetch: api.fetch, price: opus }), calls: api.calls };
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
    expect(await batch.submit(prompts.map((prompt, i) => ({ custom_id: `job1_w${String(i + 1)}`, prompt, maxTokens: 900 })))).toEqual({ id: ID, expires_at: "2026-11-10T22:00:00Z" });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe(ANTHROPIC_BATCHES_URL);
    expect(calls[0]?.body).toBe(`{"requests":[{"custom_id":"job1_w1","params":${single[0] ?? ""}},{"custom_id":"job1_w2","params":${single[1] ?? ""}}]}`);
    expect(calls[0]?.body).not.toContain('"tools"');
    expect(calls[0]?.headers["x-api-key"]).toBe("sk-batch");
  });

  it("refuses a custom_id outside the API's pattern and an empty batch before any call", async () => {
    const { batch, calls } = client(() => new Response("{}", { status: 200 }));
    await expect(batch.submit([{ custom_id: "job 1/w1", prompt: { system: "S", user: "U" }, maxTokens: 1 }])).rejects.toThrow(BatchCallError);
    await expect(batch.submit([])).rejects.toThrow(/too-large/);
    expect(calls).toHaveLength(0);
  });

  it("throws without the key in the message on an HTTP error", async () => {
    const { batch } = client(() => new Response("{}", { status: 529 }));
    await expect(batch.submit([{ custom_id: "a", prompt: { system: "S", user: "U" }, maxTokens: 1 }])).rejects.toThrow(/^batch call failed: http 529$/);
  });
});

describe("anthropicBatchClient.status", () => {
  it("reads the processing state and reports a batch the provider no longer knows", async () => {
    const { batch, calls } = client((call) =>
      call.url.endsWith(ID)
        ? new Response(JSON.stringify({ id: ID, processing_status: "ended", expires_at: "2026-11-10T22:00:00Z", ended_at: "2026-11-09T23:00:00Z", results_url: "https://example.org/x" }), { status: 200 })
        : new Response("{}", { status: 404 }),
    );
    expect(await batch.status(ID)).toEqual({ processing_status: "ended", expires_at: "2026-11-10T22:00:00Z", ended_at: "2026-11-09T23:00:00Z" });
    await expect(batch.status("msgbatch_gone")).rejects.toMatchObject({ reason: "not-found" });
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["GET", `${ANTHROPIC_BATCHES_URL}/${ID}`],
      ["GET", `${ANTHROPIC_BATCHES_URL}/msgbatch_gone`],
    ]);
    await expect(batch.status("../../v1/files")).rejects.toMatchObject({ reason: "invalid" });
  });
});

describe("anthropicBatchClient.collect", () => {
  it("reports every result by custom_id, books usage at half the list price, then deletes the batch", async () => {
    const { batch, calls } = client((call) => (call.method === "DELETE" ? new Response(JSON.stringify({ id: ID, type: "message_batch_deleted" }), { status: 200 }) : new Response(resultsBody, { status: 200 })));
    const { results, deleted } = await batch.collect(ID);

    const byId = new Map(results.map((r) => [r.custom_id, r]));
    expect(byId.get("job2_w1")).toEqual({ custom_id: "job2_w1", type: "expired" });
    expect(byId.get("job1_w2")).toEqual({ custom_id: "job1_w2", type: "errored", error: "overloaded_error" });
    expect(byId.get("job3_w1")).toEqual({ custom_id: "job3_w1", type: "canceled" });
    expect(byId.get("job4_w1")).toEqual({ custom_id: "job4_w1", type: "errored", error: "invalid-answer" });
    const ok = byId.get("job1_w1") as Extract<BatchResult, { type: "succeeded" }>;
    expect(ok.text).toBe('{"nothing_found":true}');
    expect(ok.usage).toMatchObject({ input_tokens: 1_300_000, output_tokens: 10_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 200_000 });
    // Half of 100 000 × 4 + 1 000 000 × 0.2 + 200 000 × 5 + 10 000 × 20 per million (1.8 at standard rates).
    expect(ok.usage.cost_usd).toBeCloseTo(0.9, 10);

    expect(deleted).toBe(true);
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["GET", `${ANTHROPIC_BATCHES_URL}/${ID}/results`],
      ["DELETE", `${ANTHROPIC_BATCHES_URL}/${ID}`],
    ]);
    expect(calls.every((c) => c.headers["x-api-key"] === "sk-batch")).toBe(true);
  });

  it("deletes nothing when the read fails midway, so the next collect reads the results whole and deletes then", async () => {
    let reads = 0;
    const { batch, calls } = client((call) => {
      if (call.method === "DELETE") return new Response(JSON.stringify({ id: ID, type: "message_batch_deleted" }), { status: 200 });
      reads += 1;
      return reads === 1 ? new Response(breakingBody(jsonl({ custom_id: "job2_w1", result: { type: "expired" } })), { status: 200 }) : new Response(resultsBody, { status: 200 });
    });

    await expect(batch.collect(ID)).rejects.toThrow("terminated");
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);

    const again = await batch.collect(ID);
    expect(again.results).toHaveLength(5);
    expect(again.deleted).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET", "DELETE"]);
  });

  it("deletes nothing when a line is no result, and nothing when the results answer an HTTP error", async () => {
    const broken = client((call) => (call.method === "DELETE" ? new Response("{}", { status: 200 }) : new Response("{not json\n", { status: 200 })));
    await expect(broken.batch.collect(ID)).rejects.toMatchObject({ reason: "invalid" });
    const failing = client((call) => (call.method === "DELETE" ? new Response("{}", { status: 200 }) : new Response("{}", { status: 500 })));
    await expect(failing.batch.collect(ID)).rejects.toMatchObject({ reason: "http", status: 500 });
    expect([...broken.calls, ...failing.calls].filter((c) => c.method === "DELETE")).toHaveLength(0);
  });

  it("returns the read results with deleted false when the DELETE fails, and remove repeats it", async () => {
    let deletes = 0;
    const { batch, calls } = client((call) => {
      if (call.method !== "DELETE") return new Response(resultsBody, { status: 200 });
      deletes += 1;
      return new Response("{}", { status: deletes === 1 ? 500 : 200 });
    });
    const { results, deleted } = await batch.collect(ID);
    expect(results).toHaveLength(5);
    expect(deleted).toBe(false);
    await batch.remove(ID);
    expect(calls.map((c) => c.method)).toEqual(["GET", "DELETE", "DELETE"]);
  });

  it("counts a batch the provider no longer knows as deleted", async () => {
    const { batch } = client(() => new Response("{}", { status: 404 }));
    await expect(batch.remove(ID)).resolves.toBeUndefined();
  });
});
