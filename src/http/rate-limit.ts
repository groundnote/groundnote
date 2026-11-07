import { isIPv6 } from "node:net";

const MINUTE_MS = 60_000;
/** Bounds memory when many keys (client addresses) appear; grants alone never come close. */
const MAX_KEYS = 10_000;

interface Bucket {
  tokens: number;
  at: number;
}

/**
 * In-process token bucket per key (threat model "Abuse limits", F1): `capacity` tokens, refilled
 * continuously over `windowMs` (a minute unless given). State lives in memory and starts fresh on
 * restart; one process serves one instance.
 */
export class RateLimiter {
  /** Least recently used first: every take moves its key to the end. */
  private readonly buckets = new Map<string, Bucket>();
  private readonly refillPerMs: number;

  constructor(
    private readonly capacity: number,
    private readonly now: () => Date,
    windowMs: number = MINUTE_MS,
  ) {
    this.refillPerMs = capacity / windowMs;
  }

  /** Takes one token for `key`: `0` when allowed, else the whole seconds until the next token. */
  take(key: string): number {
    const bucket = this.current(key, this.now().getTime());
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return 0;
    }
    return this.secondsUntilToken(bucket);
  }

  /** Like {@link take}, but the token stays: for a check before the work that will decide whether it is spent. */
  peek(key: string): number {
    const bucket = this.current(key, this.now().getTime());
    return bucket.tokens >= 1 ? 0 : this.secondsUntilToken(bucket);
  }

  private secondsUntilToken(bucket: Bucket): number {
    return Math.max(1, Math.ceil((1 - bucket.tokens) / this.refillPerMs / 1000));
  }

  private current(key: string, at: number): Bucket {
    const known = this.buckets.get(key);
    if (known !== undefined) {
      // A clock that steps back refills nothing instead of draining the bucket.
      const elapsed = Math.max(0, at - known.at);
      known.tokens = Math.min(this.capacity, known.tokens + elapsed * this.refillPerMs);
      known.at = Math.max(known.at, at);
      this.buckets.delete(key);
      this.buckets.set(key, known);
      return known;
    }
    // O(1): drop the least recently used key, the one most likely full again (threat model "Abuse limits").
    if (this.buckets.size >= MAX_KEYS) {
      const oldest = this.buckets.keys().next();
      if (oldest.done !== true) this.buckets.delete(oldest.value);
    }
    const fresh = { tokens: this.capacity, at };
    this.buckets.set(key, fresh);
    return fresh;
  }
}

/** Key for requests whose socket address is unknown: they share one bucket, so they stay limited. */
export const UNKNOWN_ADDRESS = "unknown";

function socketAddress(env: unknown): string | undefined {
  if (typeof env !== "object" || env === null) return undefined;
  const bindings = "server" in env && typeof env.server === "object" && env.server !== null ? env.server : env;
  if (!("incoming" in bindings) || typeof bindings.incoming !== "object" || bindings.incoming === null) return undefined;
  const incoming = bindings.incoming;
  if (!("socket" in incoming) || typeof incoming.socket !== "object" || incoming.socket === null) return undefined;
  const socket = incoming.socket;
  return "remoteAddress" in socket && typeof socket.remoteAddress === "string" ? socket.remoteAddress : undefined;
}

/** The eight groups of a valid IPv6 address; a dotted tail is groups seven and eight, whose value is not asked for here. */
function ipv6Groups(address: string): number[] {
  const [left = "", right] = address.replace(/\d+\.\d+\.\d+\.\d+$/, "0:0").split("::");
  const parts = (side: string | undefined): number[] => (side === undefined || side === "" ? [] : side.split(":").map((group) => Number.parseInt(group, 16)));
  const head = parts(left);
  const tail = parts(right);
  return [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}

/**
 * The key of an address: one customer gets a whole /64, so an IPv6 address counts by that prefix, in one
 * spelling. IPv4, IPv4-mapped (a single IPv4 sender, not a network) and anything else stay as they are.
 */
function addressKey(address: string): string {
  if (!isIPv6(address)) return address;
  const groups = ipv6Groups(address.replace(/%.*$/, ""));
  const mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  return mapped ? address : `${groups.slice(0, 4).map((group) => group.toString(16)).join(":")}::/64`;
}

/**
 * The client address for per-address limits: the socket peer from `@hono/node-server`. Only with
 * `trustedProxy` the last `X-Forwarded-For` entry counts, the one the trusted proxy appended. IPv6 counts by /64.
 */
export function clientAddress(request: { env: unknown; header(name: string): string | undefined }, trustedProxy: boolean): string {
  if (trustedProxy) {
    const forwarded = request.header("x-forwarded-for")?.split(",").at(-1)?.trim();
    if (forwarded !== undefined && forwarded !== "") return addressKey(forwarded);
  }
  return addressKey(socketAddress(request.env) ?? UNKNOWN_ADDRESS);
}
