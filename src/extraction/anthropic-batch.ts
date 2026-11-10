import { z } from "zod";
import type { TokenPrice } from "../config/memory/prices.js";
import type { RenderedPrompt, Usage } from "../contracts/extraction.js";
import { apiHeaders, MAX_ANSWER_BYTES, messageParams, readAnswer, readUsage } from "./anthropic.js";
import { addUsage } from "./usage.js";

/**
 * The Message Batches API for the internal runner: submit the windows of many jobs at once at half the price, ask for
 * the state, list and cancel batches, and collect the results, which deletes the batch at the provider. API form from
 * platform.claude.com (`build-with-claude/batch-processing`, `api/messages/batches/{create,retrieve,list,cancel,results,
 * delete}`, retrieved 2026-11-09). Batches are not eligible for zero data retention and the provider keeps their
 * results for 29 days, so `collect` deletes a batch as soon as its results are read. Same key and headers as
 * `anthropicModel`; a request carries `messageParams` byte for byte, never `tools`. Errors and results carry ids and
 * types only, never text.
 */

export const ANTHROPIC_BATCHES_URL = "https://api.anthropic.com/v1/messages/batches";
/** Limits of one batch (batch-processing, "Batch limitations"). */
export const MAX_BATCH_REQUESTS = 100_000;
export const MAX_BATCH_BYTES = 256 * 1024 * 1024;
const CUSTOM_ID = /^[a-zA-Z0-9_-]{1,64}$/;
/** A batch id goes into the path; anything else than an id from the API is refused before a call. */
const BATCH_ID = /^[a-zA-Z0-9_-]{1,128}$/;
/** One result line holds one answer and its frame, counted in bytes. */
const MAX_LINE_BYTES = MAX_ANSWER_BYTES + 64 * 1024;
/** Bytes of an oversized line kept to name its `custom_id`, which the API writes first. */
const HEAD_BYTES = 256;
const HEAD_ID = /^\s*\{\s*"custom_id"\s*:\s*"([a-zA-Z0-9_-]{1,64})"/;
/**
 * Upper bounds per call. A transfer has 10 minutes; the batch runner submits at most `BATCH_REQUESTS_MAX` requests, whose
 * results stay far below what a slow line moves in that time (`batch.ts`), so the timeout ends a stalled transfer only.
 */
const CALL_TIMEOUT_MS = 60_000;
const TRANSFER_TIMEOUT_MS = 10 * 60_000;
const LIST_LIMIT_MAX = 1000;

export class BatchCallError extends Error {
  constructor(readonly reason: "http" | "invalid" | "too-large" | "not-found", readonly status: number | null) {
    super(`batch call failed: ${reason}${status === null ? "" : ` ${String(status)}`}`);
    this.name = "BatchCallError";
  }
}

export interface BatchRequest {
  /** Ids only (`^[a-zA-Z0-9_-]{1,64}$`), unique in the batch; results come back in any order and are matched by it alone. */
  custom_id: string;
  prompt: RenderedPrompt;
  maxTokens: number;
}

export interface BatchStatus {
  id: string;
  processing_status: "in_progress" | "canceling" | "ended";
  /** When the provider made the batch; the batch runner finds a batch whose submit answer was lost by it. */
  created_at: string;
  /** Requests by state; their sum is the batch's request count, which rules out a foreign batch without reading it. */
  request_counts: { processing: number; succeeded: number; errored: number; canceled: number; expired: number };
  expires_at: string;
  ended_at: string | null;
}

/**
 * The result of one request. `errored` carries the API's error type, `invalid-answer` for a success without the
 * answer's shape, or `unreadable` for a line that could not be read; `usage` is the paid usage of a success that could
 * not be used, when it was readable, so it still counts against the cap.
 */
export type BatchResult =
  | { type: "succeeded"; text: string; usage: Usage }
  | { type: "errored"; error: string; usage?: Usage }
  | { type: "canceled" }
  | { type: "expired" };

export interface CollectedBatch {
  /** By `custom_id`; a `Map`, so no id can reach an object's prototype. */
  results: Map<string, BatchResult>;
  /** Lines without a valid `custom_id`, or repeating one already read; they reach no job. */
  unattributed: number;
  /** The paid usage of those lines, summed, so it still counts against the cap; null when none of them carried one. */
  unattributed_usage: Usage | null;
  deleted: boolean;
}

export interface ExtractionBatchClient {
  submit(requests: readonly BatchRequest[], signal?: AbortSignal): Promise<{ id: string; expires_at: string }>;
  status(id: string, signal?: AbortSignal): Promise<BatchStatus>;
  /** One page of the workspace's batches, newest first; `after_id` is the `last_id` of the page before. */
  list(page?: { after_id?: string; limit?: number }, signal?: AbortSignal): Promise<{ batches: BatchStatus[]; has_more: boolean; last_id: string | null }>;
  /** Asks the provider to stop a batch before it ends; it turns `canceling`, then `ended` with what had run. */
  cancel(id: string, signal?: AbortSignal): Promise<BatchStatus>;
  /**
   * Reads every result of an ended batch, then deletes the batch. A line that cannot be read becomes an
   * `errored(unreadable)` result and does not stop the read. Only a failed transport (HTTP error, broken stream,
   * timeout) throws, and then nothing is deleted: the results stay downloadable and the next `collect` reads them
   * whole, instead of paying the succeeded requests a second time. `deleted: false` means the results were read but
   * the DELETE failed; `remove` repeats it.
   */
  collect(id: string, signal?: AbortSignal): Promise<CollectedBatch>;
  /**
   * Reads the results of an ended batch and deletes nothing: only to tell by its `custom_id`s whether a batch is the one a
   * lost submit answer left behind, which `collect` then reads and deletes.
   */
  results(id: string, signal?: AbortSignal): Promise<Omit<CollectedBatch, "deleted">>;
  /** DELETE of a batch; one the provider no longer knows counts as deleted. */
  remove(id: string, signal?: AbortSignal): Promise<void>;
}

export interface AnthropicBatchDeps {
  apiKey: string;
  model: string;
  fetch: typeof fetch;
  /** Standard rates; results are booked at `BATCH_PRICE_FACTOR` of them. */
  price: TokenPrice;
}

/**
 * A time of the provider: RFC 3339 with an offset (`+00:00`) and fractions of any length, as the API writes it, turned
 * into `toISOString` form (UTC, milliseconds, `Z`), the only form the batch table's CHECK and our time sums take.
 */
const Time = z.iso.datetime({ offset: true }).transform((s) => new Date(s).toISOString());
const Created = z.object({ id: z.string().regex(BATCH_ID), expires_at: Time });
const Batch = z.object({
  id: z.string().regex(BATCH_ID),
  processing_status: z.enum(["in_progress", "canceling", "ended"]),
  created_at: Time,
  request_counts: z
    .object({
      processing: z.number().int().min(0),
      succeeded: z.number().int().min(0),
      errored: z.number().int().min(0),
      canceled: z.number().int().min(0),
      expired: z.number().int().min(0),
    })
    .strip(),
  expires_at: Time,
  ended_at: Time.nullable(),
});
const Page = z.object({ data: z.array(Batch), has_more: z.boolean(), last_id: z.string().nullable() });
const Line = z.object({
  custom_id: z.string().regex(CUSTOM_ID),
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
  if (Buffer.byteLength(text) > MAX_LINE_BYTES) throw new BatchCallError("too-large", res.status);
  if (res.status === 404) throw new BatchCallError("not-found", 404);
  if (!res.ok) throw new BatchCallError("http", res.status);
  try {
    return JSON.parse(text);
  } catch {
    throw new BatchCallError("invalid", res.status);
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  return parts.length === 1 && parts[0] !== undefined ? parts[0] : Buffer.concat(parts);
}

/** A JSONL line as bytes, or the head of a line above `MAX_LINE_BYTES`, whose rest is skipped unread. */
type RawLine = { bytes: Uint8Array } | { oversized: Uint8Array };

/** The lines of a JSONL body as they arrive, split and measured in bytes. */
async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<RawLine> {
  const reader = body.getReader();
  let parts: Uint8Array[] = [];
  let size = 0;
  let head: Uint8Array | null = null;
  const take = (chunk: Uint8Array): void => {
    if (head !== null || chunk.length === 0) return;
    if (size + chunk.length <= MAX_LINE_BYTES) {
      parts.push(chunk);
      size += chunk.length;
      return;
    }
    head = concat([...parts, chunk]).slice(0, HEAD_BYTES);
    parts = [];
  };
  const finish = (): RawLine | undefined => {
    const line: RawLine | undefined = head !== null ? { oversized: head } : size > 0 ? { bytes: concat(parts) } : undefined;
    parts = [];
    size = 0;
    head = null;
    return line;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      let start = 0;
      for (let nl = value.indexOf(0x0a, start); nl !== -1; nl = value.indexOf(0x0a, start)) {
        take(value.subarray(start, nl));
        const line = finish();
        if (line !== undefined) yield line;
        start = nl + 1;
      }
      take(value.subarray(start));
    }
    const last = finish();
    if (last !== undefined) yield last;
  } finally {
    // Frees the connection when the read stops early; on a stream that already failed, cancel rejects with that error.
    await reader.cancel().catch(() => undefined);
  }
}

const decoder = new TextDecoder("utf-8", { fatal: true });

function headId(bytes: Uint8Array): string | null {
  return HEAD_ID.exec(new TextDecoder().decode(bytes.subarray(0, HEAD_BYTES)))?.[1] ?? null;
}

function idOf(raw: unknown): string | null {
  if (raw === null || typeof raw !== "object" || !("custom_id" in raw)) return null;
  const id = raw.custom_id;
  return typeof id === "string" && CUSTOM_ID.test(id) ? id : null;
}

function succeededMessage(raw: unknown): unknown {
  const parsed = z.object({ result: z.object({ type: z.literal("succeeded"), message: z.unknown() }) }).safeParse(raw);
  return parsed.success ? parsed.data.result.message : undefined;
}

function unreadable(custom_id: string | null, usage?: Usage): { custom_id: string | null; result: BatchResult } {
  return { custom_id, result: { type: "errored", error: "unreadable", ...(usage === undefined ? {} : { usage }) } };
}

function resultOf(line: RawLine, price: TokenPrice): { custom_id: string | null; result: BatchResult } | undefined {
  if ("oversized" in line) return unreadable(headId(line.oversized));
  let raw: unknown;
  try {
    const text = decoder.decode(line.bytes);
    if (text.trim() === "") return undefined;
    raw = JSON.parse(text);
  } catch {
    return unreadable(headId(line.bytes));
  }
  const paid = (message: unknown): Usage | undefined => readUsage(message, price, "batch");
  const parsed = Line.safeParse(raw);
  if (!parsed.success) return unreadable(idOf(raw), paid(succeededMessage(raw)));
  const { custom_id, result } = parsed.data;
  switch (result.type) {
    case "succeeded": {
      let answer: ReturnType<typeof readAnswer>;
      try {
        answer = readAnswer(result.message, price, "batch");
      } catch (error) {
        // A pathological answer (nesting deep enough to overflow the stack) must not stop the read of the others; any other error is a bug.
        if (!(error instanceof RangeError)) throw error;
        return unreadable(custom_id, paid(result.message));
      }
      if (answer !== undefined) return { custom_id, result: { type: "succeeded", ...answer } };
      const usage = paid(result.message);
      return { custom_id, result: { type: "errored", error: "invalid-answer", ...(usage === undefined ? {} : { usage }) } };
    }
    case "errored":
      return { custom_id, result: { type: "errored", error: result.error.error.type } };
    default:
      return { custom_id, result: { type: result.type } };
  }
}

export function anthropicBatchClient(deps: AnthropicBatchDeps): ExtractionBatchClient {
  const headers = apiHeaders(deps.apiKey);

  function init(method: string, signal: AbortSignal | undefined, timeoutMs: number, body?: string): RequestInit {
    const timeout = AbortSignal.timeout(timeoutMs);
    return {
      method,
      headers,
      // A redirect would carry the key to another host.
      redirect: "error",
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
      ...(body === undefined ? {} : { body }),
    };
  }

  function batchOf(raw: unknown): BatchStatus {
    const batch = Batch.safeParse(raw);
    if (!batch.success) throw new BatchCallError("invalid", null);
    return batch.data;
  }

  async function remove(id: string, signal?: AbortSignal): Promise<void> {
    const res = await deps.fetch(batchUrl(id), init("DELETE", signal, CALL_TIMEOUT_MS));
    await res.body?.cancel();
    if (res.ok || res.status === 404) return;
    throw new BatchCallError("http", res.status);
  }

  async function read(id: string, signal: AbortSignal | undefined): Promise<Omit<CollectedBatch, "deleted">> {
    const res = await deps.fetch(batchUrl(id, "/results"), init("GET", signal, TRANSFER_TIMEOUT_MS));
    if (!res.ok || res.body === null) {
      await res.body?.cancel();
      throw res.status === 404 ? new BatchCallError("not-found", 404) : new BatchCallError("http", res.status);
    }
    const results = new Map<string, BatchResult>();
    let unattributed = 0;
    let unattributedUsage: Usage | null = null;
    for await (const line of lines(res.body)) {
      const entry = resultOf(line, deps.price);
      if (entry === undefined) continue;
      if (entry.custom_id !== null && !results.has(entry.custom_id)) {
        results.set(entry.custom_id, entry.result);
        continue;
      }
      unattributed += 1;
      const usage = "usage" in entry.result ? entry.result.usage : undefined;
      if (usage !== undefined) unattributedUsage = unattributedUsage === null ? usage : addUsage(unattributedUsage, usage);
    }
    return { results, unattributed, unattributed_usage: unattributedUsage };
  }

  return {
    async submit(requests, signal) {
      if (requests.length === 0 || requests.length > MAX_BATCH_REQUESTS) throw new BatchCallError("too-large", null);
      const ids = new Set(requests.map((r) => r.custom_id));
      if (ids.size !== requests.length || requests.some((r) => !CUSTOM_ID.test(r.custom_id))) throw new BatchCallError("invalid", null);
      const body = JSON.stringify({
        requests: requests.map((r) => ({ custom_id: r.custom_id, params: messageParams(deps.model, r.prompt, r.maxTokens) })),
      });
      if (Buffer.byteLength(body) > MAX_BATCH_BYTES) throw new BatchCallError("too-large", null);
      const created = Created.safeParse(await json(await deps.fetch(ANTHROPIC_BATCHES_URL, init("POST", signal, TRANSFER_TIMEOUT_MS, body))));
      if (!created.success) throw new BatchCallError("invalid", null);
      return created.data;
    },

    async status(id, signal) {
      return batchOf(await json(await deps.fetch(batchUrl(id), init("GET", signal, CALL_TIMEOUT_MS))));
    },

    async list(page = {}, signal) {
      const query = new URLSearchParams();
      if (page.after_id !== undefined) {
        if (!BATCH_ID.test(page.after_id)) throw new BatchCallError("invalid", null);
        query.set("after_id", page.after_id);
      }
      if (page.limit !== undefined) {
        if (!Number.isInteger(page.limit) || page.limit < 1 || page.limit > LIST_LIMIT_MAX) throw new BatchCallError("invalid", null);
        query.set("limit", String(page.limit));
      }
      const url = query.size === 0 ? ANTHROPIC_BATCHES_URL : `${ANTHROPIC_BATCHES_URL}?${query.toString()}`;
      const parsed = Page.safeParse(await json(await deps.fetch(url, init("GET", signal, CALL_TIMEOUT_MS))));
      if (!parsed.success) throw new BatchCallError("invalid", null);
      return { batches: parsed.data.data, has_more: parsed.data.has_more, last_id: parsed.data.last_id };
    },

    async cancel(id, signal) {
      return batchOf(await json(await deps.fetch(batchUrl(id, "/cancel"), init("POST", signal, CALL_TIMEOUT_MS))));
    },

    async collect(id, signal) {
      const collected = await read(id, signal);
      try {
        await remove(id, signal);
        return { ...collected, deleted: true };
      } catch {
        // The results are read and must reach the jobs; the caller repeats the DELETE with `remove`.
        return { ...collected, deleted: false };
      }
    },

    results: read,

    remove,
  };
}
