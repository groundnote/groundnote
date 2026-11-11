import type { AddressInfo } from "node:net";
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

/** Binds an app's fetch handler to `host:port`; port 0 picks a free port. */
export function listen(fetch: FetchHandler, host: string, port: number): Promise<Listener> {
  const server = createAdaptorServer({
    fetch,
    serverOptions: { headersTimeout: HEADERS_TIMEOUT_MS, requestTimeout: REQUEST_TIMEOUT_MS, connectionsCheckingInterval: CONNECTIONS_CHECK_MS },
  });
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
