import { CALLER_TTL_S_DEFAULT, type SealedConfig } from "../config/sealed.js";
import { VALUE_BUCKET } from "./envelope.js";

/**
 * The values released to the sink `caller` (architecture.md §16.14 4g, §16.17 4g-4): in memory only, one `Buffer` per
 * release, held for the requesting grant until its one fetch, `delivery_ttl_s` or the end of the process, and zeroed at
 * each of them. A value is never a string here, never in SQLite, a log, an export or a backup. Bounded per grant and per
 * instance, so a holder's answers cannot grow the host's memory without end.
 */

/** A value is at most 512 characters (`envelope.ts`) of at most 4 UTF-8 bytes each: a whole number of value buckets. */
export const CALLER_PART_MAX_BYTES = 8 * VALUE_BUCKET;
/** At most this many values wait for one grant at once; as many as the grant has waiting places (4g-2). */
export const CALLER_HELD_PER_GRANT = 4;
/** At most this many values wait on the instance at once, whatever grant. */
export const CALLER_HELD_PER_INSTANCE = 64;

interface Held {
  grant: string;
  value: Buffer;
  until: number;
  timer: NodeJS.Timeout;
}

export interface CallerStoreOptions {
  perGrant?: number;
  perInstance?: number;
  /** Test seam: sees each held `Buffer` once, so a test can check that it is zeroed after the fetch or the ttl. */
  observe?: (value: Buffer) => void;
  /** Test seam: sees each answer's own copy (`answerCopy`), so a test can check that it is zeroed once it was sent. */
  observeAnswer?: (copy: Uint8Array) => void;
}

/** The store of an instance: `release.delivery_ttl_s` in seconds, its default without the `sealed` block. */
export function callerStoreFor(sealed: SealedConfig | undefined, options: CallerStoreOptions = {}): CallerStore {
  return new CallerStore((sealed?.release.delivery_ttl_s ?? CALLER_TTL_S_DEFAULT) * 1000, options);
}

/** The key of a held value: the scope and the release id, as the channel keys its hand-overs. */
export const callerKey = (scope: string, releaseId: string): string => `${scope}/${releaseId}`;

export class CallerStore {
  private readonly held = new Map<string, Held>();
  private readonly perGrant: number;
  private readonly perInstance: number;
  private readonly observe: ((value: Buffer) => void) | undefined;
  private readonly observeAnswer: ((copy: Uint8Array) => void) | undefined;

  constructor(
    private readonly ttlMs: number,
    options: CallerStoreOptions = {},
  ) {
    this.perGrant = options.perGrant ?? CALLER_HELD_PER_GRANT;
    this.perInstance = options.perInstance ?? CALLER_HELD_PER_INSTANCE;
    this.observe = options.observe;
    this.observeAnswer = options.observeAnswer;
  }

  /**
   * The answer's own copy of a taken value: `new Uint8Array` copies into memory of its own, where `Buffer.from` could
   * take a slice of the shared pool. The route zeroes it once it was sent.
   */
  answerCopy(value: Buffer): Uint8Array {
    const copy = new Uint8Array(value);
    this.observeAnswer?.(copy);
    return copy;
  }

  /** Whether a value for `grant` fits now, after the values past their ttl are zeroed. */
  admits(grant: string, now: Date): boolean {
    this.sweep(now);
    if (this.held.size >= this.perInstance) return false;
    let count = 0;
    for (const entry of this.held.values()) if (entry.grant === grant) count += 1;
    return count < this.perGrant;
  }

  /**
   * Holds a copy of `part` for `grant` until `now` plus the ttl; the caller zeroes its own bytes. False when the bounds
   * are full or the key is held already, and then nothing is copied.
   */
  hold(key: string, grant: string, part: Uint8Array, now: Date): boolean {
    if (this.held.has(key) || !this.admits(grant, now)) return false;
    // `alloc`, never `allocUnsafe`: a pooled slice would share memory that zeroing this buffer does not clear.
    const value = Buffer.alloc(part.length);
    value.set(part);
    const timer = setTimeout(() => {
      this.drop(key);
    }, this.ttlMs);
    timer.unref();
    this.held.set(key, { grant, value, until: now.getTime() + this.ttlMs, timer });
    this.observe?.(value);
    return true;
  }

  /**
   * Takes the value out for its grant, once. Another grant's take finds nothing and leaves the value for its own. The
   * caller zeroes the returned buffer once it has built the answer.
   */
  take(key: string, grant: string, now: Date): Buffer | undefined {
    this.sweep(now);
    const entry = this.held.get(key);
    if (entry?.grant !== grant) return undefined;
    clearTimeout(entry.timer);
    this.held.delete(key);
    return entry.value;
  }

  /**
   * Whether the value held for `grant` passes `test`, read in place and left held; undefined when none is held. For a
   * check that must not take the value (whether the MCP tool can carry it, 16.15 5e); `test` keeps no reference.
   */
  passes(key: string, grant: string, now: Date, test: (value: Uint8Array) => boolean): boolean | undefined {
    this.sweep(now);
    const entry = this.held.get(key);
    return entry?.grant === grant ? test(entry.value) : undefined;
  }

  /** Zeroes every held value; at the end of the process. */
  clear(): void {
    for (const key of [...this.held.keys()]) this.drop(key);
  }

  private sweep(now: Date): void {
    for (const [key, entry] of this.held) if (entry.until <= now.getTime()) this.drop(key);
  }

  private drop(key: string): void {
    const entry = this.held.get(key);
    if (entry === undefined) return;
    clearTimeout(entry.timer);
    entry.value.fill(0);
    this.held.delete(key);
  }
}
