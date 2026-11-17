import { createServer as createHttpsServer, Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { createAdaptorServer, type ServerType } from "@hono/node-server";
import { firstRequestDeadline, limitPerPeer, PEER_BOUNDS, type PeerBounds } from "../sealed/peer-limits.js";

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
 * reaches it before it authenticates, so no peer may hold what the holders need; the bounds per peer are shared with
 * the holder's direct path (`src/sealed/peer-limits.ts`).
 */
export interface TlsBounds extends PeerBounds {
  /** A peer that has not finished its handshake after this long only holds a socket. */
  handshakeTimeoutMs: number;
}

/** A TLS handshake on a private interface takes milliseconds; Node's default would be 120 s. */
export const TLS_BOUNDS: TlsBounds = { handshakeTimeoutMs: 10_000, ...PEER_BOUNDS };

/** PEM key and certificate of a TLS listener; tests shorten the bounds. */
export interface ListenTls {
  key: string;
  cert: string;
  bounds?: Partial<TlsBounds>;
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
  firstRequestDeadline(server, bounds.requestDeadlineMs, "secureConnection");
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
