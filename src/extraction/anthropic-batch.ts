import { z } from "zod";
import type { TokenPrice } from "../config/memory/prices.js";
import type { RenderedPrompt, Usage } from "../contracts/extraction.js";
import { apiHeaders, MAX_ANSWER_BYTES, messageParams, readAnswer } from "./anthropic.js";

/**
 * The Message Batches API for the internal runner: submit the windows of many jobs at once at half the price, ask for
 * the state, and collect the results, which deletes the batch at the provider. API form from platform.claude.com
 * (`build-with-claude/batch-processing`, `api/messages/batches/{create,retrieve,results,delete}`, retrieved
 * 2026-11-09). Batches are not eligible for zero data retention and the provider keeps their results for 29 days, so
 * `collect` deletes a batch as soon as its results are read. Same key and headers as `anthropicModel`; a request
 * carries `messageParams` byte for byte, never `tools`. Errors and results carry ids and types only, never text.
 */

export const ANTHROPIC_BATCHES_URL = "https://api.anthropic.com/v1/messages/batches";
/** Limits of one batch (batch-processing, "Batch limitations"). */
export const MAX_BATCH_REQUESTS = 100_000;
export const MAX_BATCH_BYTES = 256 * 1024 * 1024;
const CUSTOM_ID = /^[a-zA-Z0-9_-]{1,64}$/;
/** A batch id goes into the path; anything else than an id from the API is refused before a call. */
const BATCH_ID = /^[a-zA-Z0-9_-]{1,128}$/;
/** One result line holds one answer and its frame. */
const MAX_LINE_BYTES = MAX_ANSWER_BYTES + 64 * 1024;

export class BatchCallError extends Error {
  constructor(readonly reason: "http" | "invalid" | "too-large" | "not-found", readonly status: number | null) {
    super(`batch call failed: ${reason}${status === null ? "" : ` ${String(status)}`}`);
    this.name = "BatchCallError";
  }
}

export interface BatchRequest {
  /** Ids only (`^[a-zA-Z0-9_-]{1,64}$`); results come back in any order and are matched by it alone. */
  custom_id: string;
  prompt: RenderedPrompt;
  maxTokens: number;
}

export interface BatchStatus {
  processing_status: "in_progress" | "canceling" | "ended";
  expires_at: string;
  ended_at: string | null;
}

/** `errored` carries the error type of the API, or `invalid-answer` for a success without the answer's shape. */
export type BatchResult = { custom_id: string } & (
  | { type: "succeeded"; text: string; usage: Usage }
  | { type: "errored"; error: string }
  | { type: "canceled" }
  | { type: "expired" }
);

export interface ExtractionBatchClient {
  submit(requests: readonly BatchRequest[]): Promise<{ id: string; expires_at: string }>;
  status(id: string): Promise<BatchStatus>;
  /**
   * Reads every result of an ended batch, then deletes the batch. A read that fails midway throws and deletes
   * nothing: the results stay downloadable, and the next `collect` reads them whole, instead of paying the
   * succeeded requests a second time. `deleted: false` means the results were read but the DELETE failed; `remove`
   * repeats it.
   */
  collect(id: string): Promise<{ results: BatchResult[]; deleted: boolean }>;
  /** DELETE of a batch; one the provider no longer knows counts as deleted. */
  remove(id: string): Promise<void>;
}

export interface AnthropicBatchDeps {
  apiKey: string;
  model: string;
  fetch: typeof fetch;
  /** Standard rates; results are booked at `BATCH_PRICE_FACTOR` of them. */
  price: TokenPrice;
}

const Created = z.object({ id: z.string().regex(BATCH_ID), expires_at: z.string() });
const Status = z.object({ processing_status: z.enum(["in_progress", "canceling", "ended"]), expires_at: z.string(), ended_at: z.string().nullable() });
const Line = z.object({
  custom_id: z.string(),
  result: z.discriminatedUnion("type", [
    z.object({ type: z.literal("succeeded"), message: z.unknown() }),
    z.object({ type: z.literal("errored"), error: z.object({ error: z.object({ type: z.string() }) }) }),
    z.object({ type: z.literal("canceled") }),
    z.object({ type: z.literal("expired") }),
  ]),
});

function batchUrl(id: string, suffix = ""): string {
  if (!BATCH_ID.test(id)) throw new BatchCallError("invalid", null);
  return `${ANTHROPIC_BATCHES_URL}/${id}${suffix}`;
}

async function json(res: Response): Promise<unknown> {
  const text = await res.text();
  if (text.length > MAX_LINE_BYTES) throw new BatchCallError("too-large", res.status);
  if (res.status === 404) throw new BatchCallError("not-found", 404);
  if (!res.ok) throw new BatchCallError("http", res.status);
  try {
    return JSON.parse(text);
  } catch {
    throw new BatchCallError("invalid", res.status);
  }
}

/** The lines of a JSONL body as they arrive; a line above `MAX_LINE_BYTES` ends the read. */
async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  for (;;) {
    const { done, value } = await reader.read();
    rest += done ? decoder.decode() : decoder.decode(value, { stream: true });
    const parts = rest.split("\n");
    rest = parts.pop() ?? "";
    for (const part of parts) if (part.trim() !== "") yield part;
    if (rest.length > MAX_LINE_BYTES) throw new BatchCallError("too-large", null);
    if (done) break;
  }
  if (rest.trim() !== "") yield rest;
}

function resultOf(line: string, price: TokenPrice): BatchResult {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new BatchCallError("invalid", null);
  }
  const parsed = Line.safeParse(raw);
  if (!parsed.success) throw new BatchCallError("invalid", null);
  const { custom_id, result } = parsed.data;
  switch (result.type) {
    case "succeeded": {
      const answer = readAnswer(result.message, price, "batch");
      return answer === undefined ? { custom_id, type: "errored", error: "invalid-answer" } : { custom_id, type: "succeeded", ...answer };
    }
    case "errored":
      return { custom_id, type: "errored", error: result.error.error.type };
    default:
      return { custom_id, type: result.type };
  }
}

export function anthropicBatchClient(deps: AnthropicBatchDeps): ExtractionBatchClient {
  const headers = apiHeaders(deps.apiKey);

  async function remove(id: string): Promise<void> {
    const res = await deps.fetch(batchUrl(id), { method: "DELETE", headers });
    await res.body?.cancel();
    if (res.ok || res.status === 404) return;
    throw new BatchCallError("http", res.status);
  }

  async function read(id: string): Promise<BatchResult[]> {
    const res = await deps.fetch(batchUrl(id, "/results"), { method: "GET", headers });
    if (res.status === 404) throw new BatchCallError("not-found", 404);
    if (!res.ok || res.body === null) throw new BatchCallError("http", res.status);
    const results: BatchResult[] = [];
    for await (const line of lines(res.body)) results.push(resultOf(line, deps.price));
    return results;
  }

  return {
    async submit(requests) {
      if (requests.length === 0 || requests.length > MAX_BATCH_REQUESTS) throw new BatchCallError("too-large", null);
      if (requests.some((r) => !CUSTOM_ID.test(r.custom_id))) throw new BatchCallError("invalid", null);
      const body = JSON.stringify({
        requests: requests.map((r) => ({ custom_id: r.custom_id, params: messageParams(deps.model, r.prompt, r.maxTokens) })),
      });
      if (Buffer.byteLength(body) > MAX_BATCH_BYTES) throw new BatchCallError("too-large", null);
      const created = Created.safeParse(await json(await deps.fetch(ANTHROPIC_BATCHES_URL, { method: "POST", headers, body })));
      if (!created.success) throw new BatchCallError("invalid", null);
      return created.data;
    },

    async status(id) {
      const status = Status.safeParse(await json(await deps.fetch(batchUrl(id), { method: "GET", headers })));
      if (!status.success) throw new BatchCallError("invalid", null);
      return status.data;
    },

    async collect(id) {
      const results = await read(id);
      try {
        await remove(id);
        return { results, deleted: true };
      } catch {
        // The results are read and must reach the jobs; the caller repeats the DELETE with `remove`.
        return { results, deleted: false };
      }
    },

    remove,
  };
}
