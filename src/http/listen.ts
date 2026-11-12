import type { IncomingMessage } from "node:http";
import { createServer as createHttpsServer, Server as HttpsServer } from "node:https";
import { isIPv4, isIPv6, type AddressInfo, type Server, type Socket } from "node:net";
import { createAdaptorServer, type ServerType } from "@hono/node-server";

export interface Listener {
  server: ServerType;
  host: string;
  port: number;
  close(): Promise<void>;
}

type FetchHandler = Parameters<typeof createAdaptorServer>[0]["fetch"];

/**
 * Node's defaults (60 s, 300 s, checked every 30 s) let a silent client keep a connection for 330 s.
 * 120 s bounds every other request; `POST /v1/sources` (10 MiB in 90 s, architecture.md 6.2) and the
 * event routes read their bodies within their own, shorter time (docs/feeders.md §8).
 */
export const HEADERS_TIMEOUT_MS = 20_000;
export const REQUEST_TIMEOUT_MS = 120_000;
const CONNECTIONS_CHECK_MS = 5_000;

/**
 * `requestTimeout` ends once the request is in and `keepAliveTimeout` starts once the answer is out, so a client
 * that stops reading held its answer in memory for as long as it liked. Node's socket timeout fires after this
 * long without progress: a byte read, a write completed, or a large write that moved on (net.js compares the
 * write queue before it fires). The first firing after a write compares with the whole write and lets it pass,
 * so a peer that moves nothing is destroyed with its buffers after 60 to 120 s. A slow reader and a stream that
 * sends within the time stay open; a slow reader only bounds itself (D430). 60 s is nginx's `send_timeout` and
 * `client_body_timeout` (D430, docs/architecture.md §6).
 */
export const IDLE_TIMEOUT_MS = 60_000;

/**
 * The bounds of a TLS listener, which only the key-holder channel has (16.14 4d-1). Any host on the private network
 * reaches it before it authenticates, so no peer may hold what the holders need.
 */
export interface TlsBounds {
  /** A peer that has not finished its handshake after this long only holds a socket. */
  handshakeTimeoutMs: number;
  /**
   * From the finished handshake to the headers of the first request, and from the first byte of a request to its
   * end: a peer that sends nothing is cut here, not after the 60 s idle time or the 20 s and 120 s of the other
   * listeners. Node's `headersTimeout` starts only with the first byte, so the time before it is a timer of its own.
   * Only the request counts; the answer of a long poll may take longer and is bounded by `IDLE_TIMEOUT_MS` like every answer.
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

/** A TLS handshake on a private interface takes milliseconds; Node's default would be 120 s. */
export const TLS_BOUNDS: TlsBounds = { handshakeTimeoutMs: 10_000, requestDeadlineMs: 10_000, checkIntervalMs: 1_000, maxPerAddress: 4, maxPerPrefix: 16, maxConnections: 256 };

/** PEM key and certificate of a TLS listener; tests shorten the bounds. */
export interface ListenTls {
  key: string;
  cert: string;
  bounds?: Partial<TlsBounds>;
}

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

  constructor(private readonly bounds: Pick<TlsBounds, "maxPerAddress" | "maxPerPrefix">) {}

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
function limitPerPeer(server: Server, bounds: Pick<TlsBounds, "maxPerAddress" | "maxPerPrefix">): void {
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

/** Destroys a TLS socket whose first request has not arrived `ms` after its handshake. */
function firstRequestDeadline(server: Server, ms: number): void {
  const timers = new WeakMap<Socket, NodeJS.Timeout>();
  server.on("secureConnection", (socket: Socket) => {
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

function tlsServer(fetch: FetchHandler, tls: ListenTls, bounds: TlsBounds): ServerType {
  const server = createAdaptorServer({
    fetch,
    createServer: createHttpsServer,
    serverOptions: {
      key: tls.key,
      cert: tls.cert,
      minVersion: "TLSv1.3",
      handshakeTimeout: bounds.handshakeTimeoutMs,
      headersTimeout: bounds.requestDeadlineMs,
      requestTimeout: bounds.requestDeadlineMs,
      connectionsCheckingInterval: bounds.checkIntervalMs,
    },
  });
  if (!(server instanceof HttpsServer)) throw new Error("createAdaptorServer did not build an HTTPS server");
  server.maxConnections = bounds.maxConnections;
  limitPerPeer(server, bounds);
  firstRequestDeadline(server, bounds.requestDeadlineMs);
  return server;
}

/** Binds an app's fetch handler to `host:port`, over TLS 1.3 when `tls` is given; port 0 picks a free port. Tests shorten `idleTimeoutMs`. */
export function listen(fetch: FetchHandler, host: string, port: number, idleTimeoutMs = IDLE_TIMEOUT_MS, tls?: ListenTls): Promise<Listener> {
  const timeouts = { headersTimeout: HEADERS_TIMEOUT_MS, requestTimeout: REQUEST_TIMEOUT_MS, connectionsCheckingInterval: CONNECTIONS_CHECK_MS };
  const server =
    tls === undefined
      ? createAdaptorServer({ fetch, serverOptions: timeouts })
      : tlsServer(fetch, tls, { ...TLS_BOUNDS, ...tls.bounds });
  server.setTimeout(idleTimeoutMs);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      const address = server.address() as AddressInfo;
      resolve({
        server,
        host,
        port: address.port,
        close: () =>
          new Promise((done, failed) => {
            server.close((error) => {
              if (error === undefined) done();
              else failed(error);
            });
          }),
      });
    });
  });
}
