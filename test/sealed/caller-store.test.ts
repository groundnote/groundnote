import { afterEach, describe, expect, it, vi } from "vitest";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { SealedConfig } from "../../src/config/sealed.js";
import { zeroWhenSent } from "../../src/http/routes/sealed-releases.js";
import { CALLER_HELD_PER_GRANT, CALLER_HELD_PER_INSTANCE, CALLER_PART_MAX_BYTES, callerKey, CallerStore, callerStoreFor } from "../../src/sealed/caller-store.js";
import { VALUE_BUCKET } from "../../src/sealed/envelope.js";

// The store of `caller` values (architecture.md §16.17 4g-4). Grants and values are invented.

const NOW = new Date("2026-11-17T10:00:00Z");
const VALUE = Buffer.from("ERFUNDEN-WERT-5521", "utf8");
const zeroed = (value: Buffer | undefined): boolean => value !== undefined && value.length > 0 && value.every((byte) => byte === 0);

function store(options: { perGrant?: number; perInstance?: number } = {}): { callers: CallerStore; observed: Buffer[] } {
  const observed: Buffer[] = [];
  return { callers: new CallerStore(30_000, { ...options, observe: (value) => observed.push(value) }), observed };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("CallerStore", () => {
  it("bounds a part by whole value buckets: 512 characters of 4 bytes", () => {
    expect(CALLER_PART_MAX_BYTES).toBe(2048);
    expect(CALLER_PART_MAX_BYTES % VALUE_BUCKET).toBe(0);
    expect([CALLER_HELD_PER_GRANT, CALLER_HELD_PER_INSTANCE]).toEqual([4, 64]);
  });

  it("holds a copy, hands it once to its grant and never to another", () => {
    const { callers, observed } = store();
    const part = Buffer.from(VALUE);
    expect(callers.hold(callerKey("acme", "rel-aaaaaaaaaaaa"), "person:1", part, NOW)).toBe(true);
    part.fill(0);
    expect(observed[0]?.equals(VALUE)).toBe(true);
    expect(callers.take(callerKey("acme", "rel-aaaaaaaaaaaa"), "person:2", NOW)).toBeUndefined();
    const taken = callers.take(callerKey("acme", "rel-aaaaaaaaaaaa"), "person:1", NOW);
    expect(taken).toBe(observed[0]);
    expect(callers.take(callerKey("acme", "rel-aaaaaaaaaaaa"), "person:1", NOW)).toBeUndefined();
    expect(callers.hold(callerKey("acme", "rel-aaaaaaaaaaaa"), "person:1", VALUE, NOW)).toBe(true);
    expect(callers.hold(callerKey("acme", "rel-aaaaaaaaaaaa"), "person:1", VALUE, NOW)).toBe(false);
  });

  it("zeroes a value at its ttl, by the clock it is asked with and by its own timer", () => {
    vi.useFakeTimers();
    const { callers, observed } = store();
    callers.hold("acme/rel-aaaaaaaaaaaa", "person:1", VALUE, NOW);
    callers.hold("acme/rel-bbbbbbbbbbbb", "person:1", VALUE, NOW);
    expect(callers.take("acme/rel-aaaaaaaaaaaa", "person:1", new Date(NOW.getTime() + 30_000))).toBeUndefined();
    expect(zeroed(observed[0])).toBe(true);
    expect(zeroed(observed[1])).toBe(true);
    callers.hold("acme/rel-cccccccccccc", "person:1", VALUE, NOW);
    expect(zeroed(observed[2])).toBe(false);
    vi.advanceTimersByTime(30_000);
    expect(zeroed(observed[2])).toBe(true);
    expect(callers.take("acme/rel-cccccccccccc", "person:1", NOW)).toBeUndefined();
  });

  it("bounds the values per grant and per instance, and a take or the ttl frees the place", () => {
    const { callers } = store({ perGrant: 2, perInstance: 3 });
    expect(callers.hold("acme/rel-1aaaaaaaaaaa", "person:1", VALUE, NOW)).toBe(true);
    expect(callers.hold("acme/rel-2aaaaaaaaaaa", "person:1", VALUE, NOW)).toBe(true);
    expect(callers.admits("person:1", NOW)).toBe(false);
    expect(callers.hold("acme/rel-3aaaaaaaaaaa", "person:1", VALUE, NOW)).toBe(false);
    expect(callers.hold("acme/rel-4aaaaaaaaaaa", "person:2", VALUE, NOW)).toBe(true);
    expect(callers.hold("acme/rel-5aaaaaaaaaaa", "person:3", VALUE, NOW)).toBe(false);
    callers.take("acme/rel-1aaaaaaaaaaa", "person:1", NOW);
    expect(callers.admits("person:1", NOW)).toBe(true);
    expect(callers.admits("person:3", NOW)).toBe(true);
    expect(callers.hold("acme/rel-5aaaaaaaaaaa", "person:3", VALUE, NOW)).toBe(true);
    expect(callers.admits("person:4", NOW)).toBe(false);
    expect(callers.admits("person:4", new Date(NOW.getTime() + 30_000))).toBe(true);
  });

  it("clear zeroes every held value", () => {
    const { callers, observed } = store();
    callers.hold("acme/rel-aaaaaaaaaaaa", "person:1", VALUE, NOW);
    callers.hold("beta/rel-aaaaaaaaaaaa", "person:2", VALUE, NOW);
    callers.clear();
    expect(observed.every(zeroed)).toBe(true);
    expect(callers.take("acme/rel-aaaaaaaaaaaa", "person:1", NOW)).toBeUndefined();
  });

  it("R3: callerStoreFor takes release.delivery_ttl_s in seconds, and 30 s without the block", () => {
    const five = callerStoreFor(SealedConfig.parse({ scopes: {}, kinds: {}, release: { delivery_ttl_s: 5 } }));
    five.hold("acme/rel-aaaaaaaaaaaa", "person:1", VALUE, NOW);
    five.hold("acme/rel-bbbbbbbbbbbb", "person:1", VALUE, NOW);
    expect(five.take("acme/rel-aaaaaaaaaaaa", "person:1", new Date(NOW.getTime() + 4_999))?.equals(VALUE)).toBe(true);
    expect(five.take("acme/rel-bbbbbbbbbbbb", "person:1", new Date(NOW.getTime() + 5_000))).toBeUndefined();
    const fallback = callerStoreFor(undefined);
    fallback.hold("acme/rel-aaaaaaaaaaaa", "person:1", VALUE, NOW);
    expect(fallback.take("acme/rel-aaaaaaaaaaaa", "person:1", new Date(NOW.getTime() + 29_999))?.equals(VALUE)).toBe(true);
  });
});

describe("zeroWhenSent (S3 of the 4g-4 review)", () => {
  const response = (): ServerResponse => new ServerResponse(new IncomingMessage(new Socket()));

  it("zeroes the answer's copy at finish or close of the server response, and leaves it without one", () => {
    for (const event of ["finish", "close"]) {
      const bytes = new Uint8Array(VALUE);
      const outgoing = response();
      zeroWhenSent({ outgoing }, bytes);
      expect(zeroed(Buffer.from(bytes)), event).toBe(false);
      outgoing.emit(event);
      expect(zeroed(Buffer.from(bytes)), event).toBe(true);
    }
    const kept = new Uint8Array(VALUE);
    zeroWhenSent(undefined, kept);
    expect(Buffer.from(kept).equals(VALUE)).toBe(true);
  });

  it("zeroes at once when the connection is already gone", () => {
    const outgoing = response();
    outgoing.destroy();
    const bytes = new Uint8Array(VALUE);
    zeroWhenSent({ outgoing }, bytes);
    expect(zeroed(Buffer.from(bytes))).toBe(true);
  });
});
