import type { IncomingMessage } from "node:http";
import { isIPv4, isIPv6, type Server, type Socket } from "node:net";

/**
 * The bounds of a listener that any host of the private network reaches before it authenticates (docs/architecture.md
 * §16.14 4d-1, 4h): the key-holder channel of the host (`src/http/listen.ts`) and the holder's direct path
 * (`src/holder/direct.ts`). Here rather than in `src/http/` because the holder's import closure holds nothing of the
 * host's HTTP layer (AT-S3).
 */
export interface PeerBounds {
  /**
   * From the connection (for TLS the finished handshake) to the headers of the first request, and from the first byte
   * of a request to its end: a peer that sends nothing is cut here, not after the 60 s idle time or the 20 s and 120 s
   * of the other listeners. Node's `headersTimeout` starts only with the first byte, so the time before it is a timer
   * of its own. Only the request counts; the answer of a long poll may take longer and is bounded by the idle time.
   */
  requestDeadlineMs: number;
  /** How often Node checks the deadline; it fires up to this much after it. */
  checkIntervalMs: number;
  /** Sockets per peer address: a holder needs one long poll and one request beside it, a reconnect a third. */
  maxPerAddress: number;
  /**
   * Sockets per IPv6 /64 (R9): one machine may rotate through the addresses of its /64, so it gets no more than this
   * however many addresses it uses, while the holders of one LAN segment, each at `maxPerAddress`, still fit beside a
   * stranger of the segment that holds its own four. IPv4 and IPv4 mapped into IPv6 count per address only.
   */
  maxPerPrefix: number;
  /**
   * The third bar: far above what some holders need at four sockets each, so many peers of the private network cannot
   * take every socket, while one host's descriptors stay bounded.
   */
  maxConnections: number;
}

export const PEER_BOUNDS: PeerBounds = { requestDeadlineMs: 10_000, checkIntervalMs: 1_000, maxPerAddress: 4, maxPerPrefix: 16, maxConnections: 256 };

/** The eight groups of an IPv6 address as numbers; the zone, if any, is dropped. */
function ipv6Groups(address: string): number[] {
  const [head = "", tail] = (address.split("%")[0] ?? "").split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  return groups.map((group) => Number.parseInt(group, 16));
}

/**
 * What the caps per peer count by: the address (IPv4 also when mapped into IPv6, IPv6 written out in full) and, for
 * IPv6, its /64, since one machine commonly holds a whole /64 (S2, R9).
 */
export function peerKeys(address: string): { address: string; prefix: string | null } {
  const mapped = address.toLowerCase().startsWith("::ffff:") ? address.slice(7) : address;
  if (isIPv4(mapped)) return { address: mapped, prefix: null };
  if (!isIPv6(address)) return { address, prefix: null };
  const groups = ipv6Groups(address).map((group) => group.toString(16));
  return { address: groups.join(":"), prefix: `${groups.slice(0, 4).join(":")}::/64` };
}

/** Counts of open sockets by key; `add` with -1 gives a place back. */
class Counts {
  private readonly open = new Map<string, number>();

  of(key: string): number {
    return this.open.get(key) ?? 0;
  }

  add(key: string, delta: 1 | -1): void {
    const next = this.of(key) + delta;
    if (next <= 0) this.open.delete(key);
    else this.open.set(key, next);
  }
}

/**
 * The places of the caps per peer: `take` gives one when the address holds fewer than `maxPerAddress` and its /64
 * fewer than `maxPerPrefix`, else null; the release gives both back.
 */
export class PeerSlots {
  private readonly addresses = new Counts();
  private readonly prefixes = new Counts();

  constructor(private readonly bounds: Pick<PeerBounds, "maxPerAddress" | "maxPerPrefix">) {}

  take(remote: string): (() => void) | null {
    const { address, prefix } = peerKeys(remote);
    if (this.addresses.of(address) >= this.bounds.maxPerAddress) return null;
    if (prefix !== null && this.prefixes.of(prefix) >= this.bounds.maxPerPrefix) return null;
    this.addresses.add(address, 1);
    if (prefix !== null) this.prefixes.add(prefix, 1);
    return () => {
      this.addresses.add(address, -1);
      if (prefix !== null) this.prefixes.add(prefix, -1);
    };
  }
}

/** Destroys a socket beyond the caps per peer at once; its places come back when it closes. */
export function limitPerPeer(server: Server, bounds: Pick<PeerBounds, "maxPerAddress" | "maxPerPrefix">): void {
  const slots = new PeerSlots(bounds);
  server.on("connection", (socket: Socket) => {
    const release = slots.take(socket.remoteAddress ?? "");
    if (release === null) {
      socket.destroy();
      return;
    }
    socket.once("close", release);
  });
}

/**
 * Destroys a socket whose first request has not arrived `ms` after `event`: `secureConnection` (the finished handshake)
 * for TLS, `connection` for plain HTTP.
 */
export function firstRequestDeadline(server: Server, ms: number, event: "connection" | "secureConnection"): void {
  const timers = new WeakMap<Socket, NodeJS.Timeout>();
  server.on(event, (socket: Socket) => {
    const timer = setTimeout(() => socket.destroy(), ms);
    timers.set(socket, timer);
    socket.once("close", () => {
      clearTimeout(timer);
    });
  });
  server.on("request", (request: IncomingMessage) => {
    clearTimeout(timers.get(request.socket));
  });
}
