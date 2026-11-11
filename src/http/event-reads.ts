import { ApiError } from "./errors.js";

/**
 * The bound on what event routes hold before a request has proved anything (docs/feeders.md §8): how
 * many bodies are being read and how many bytes those reads may reach, per sender address, per feeder and
 * over all event routes. Bytes are reserved before the first one is read, so the bound holds at every moment.
 */

export interface EventReadLimits {
  event_reads_per_address: number;
  event_read_bytes_per_address: number;
  event_reads_per_feeder: number;
  event_reads_total: number;
  event_read_bytes_per_feeder: number;
  event_read_bytes_total: number;
  event_read_timeout_ms: number;
}

interface Held {
  reads: number;
  bytes: number;
}

/** Which bound refused a read: an address's own, or the shared one of a feeder or of all routes. */
export type ReadRefusal = "address" | "shared";

const close = { connection: "close" } as const;

export class EventReads {
  private readonly total: Held = { reads: 0, bytes: 0 };
  private readonly feeders = new Map<string, Held>();
  private readonly addresses = new Map<string, Held>();

  constructor(private readonly limits: EventReadLimits) {}

  /** Whole seconds a refused sender should wait: a place is free at the latest after one read's time. */
  get retryAfterS(): number {
    return Math.ceil(this.limits.event_read_timeout_ms / 1000);
  }

  /**
   * A place for one read of up to `bytes`, or the bound that refused it. The address comes first, so an
   * address over its own bound holds nothing of what others share. The returned function gives the place
   * back; a second call does nothing.
   */
  admit(feeder: string, address: string, bytes: number): (() => void) | ReadRefusal {
    const limits = this.limits;
    const sender = this.addresses.get(address) ?? { reads: 0, bytes: 0 };
    if (sender.reads >= limits.event_reads_per_address || sender.bytes + bytes > limits.event_read_bytes_per_address) return "address";
    const held = this.feeders.get(feeder) ?? { reads: 0, bytes: 0 };
    if (held.reads >= limits.event_reads_per_feeder || this.total.reads >= limits.event_reads_total) return "shared";
    if (held.bytes + bytes > limits.event_read_bytes_per_feeder || this.total.bytes + bytes > limits.event_read_bytes_total) return "shared";
    const entries = [sender, held, this.total];
    for (const entry of entries) {
      entry.reads += 1;
      entry.bytes += bytes;
    }
    this.addresses.set(address, sender);
    this.feeders.set(feeder, held);
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      for (const entry of entries) {
        entry.reads -= 1;
        entry.bytes -= bytes;
      }
      if (sender.reads === 0) this.addresses.delete(address);
      if (held.reads === 0) this.feeders.delete(feeder);
    };
  }
}

const DECLARED_LENGTH = /^\d{1,15}$/;

function tooLarge(): ApiError {
  return new ApiError(413, "payload-too-large", {}, close);
}

/** What a read of this request has to reserve: the declared length, or the whole limit when none is declared. */
export function bytesToReserve(request: Request, limit: number): number {
  return declaredLength(request, limit) ?? limit;
}

/** The declared length of a request's body, `undefined` when it declares none; over `limit` is `413`. */
export function declaredLength(request: Request, limit: number): number | undefined {
  const declared = request.headers.get("content-length") ?? "";
  if (!DECLARED_LENGTH.test(declared)) return undefined;
  if (Number(declared) > limit) throw tooLarge();
  return Number(declared);
}

/**
 * Reads at most `limit` bytes within `timeoutMs`. Over the limit is `413` and past the time `408`; both cancel
 * the stream and answer with `connection: close`, so the server ends the connection instead of reading the rest
 * of the body as a next request; a sender that went away is `400`, for nobody to read. `beforeHold` sees each
 * chunk's size before the chunk is held; an `ApiError` it throws cancels the stream too, and carries its own
 * `connection: close`.
 */
export async function readWithin(request: Request, limit: number, timeoutMs: number, beforeHold?: (bytes: number) => void): Promise<Buffer> {
  if (request.body === null) return Buffer.alloc(0);
  const reader = request.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new ApiError(408, "read-timeout", {}, close));
    }, timeoutMs);
    timer.unref();
  });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), expired]);
      if (done) return Buffer.concat(chunks);
      total += value.byteLength;
      if (total > limit) throw tooLarge();
      beforeHold?.(value.byteLength);
      chunks.push(value);
    }
  } catch (error) {
    // A stream that already failed rejects its cancel with the same failure, which the caller is told about here.
    await reader.cancel().catch(() => undefined);
    throw error instanceof ApiError ? error : new ApiError(400, "request-aborted", {}, close);
  } finally {
    clearTimeout(timer);
  }
}
