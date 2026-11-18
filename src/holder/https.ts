import { request } from "node:https";
import type { checkServerIdentity } from "node:tls";

/**
 * The holder's one way out besides the channel: heartbeat and notifier events (16.14 4d-2). `node:https` sends no
 * `User-Agent` of its own and follows no redirect, so a request carries only what the caller gives (V5); a 3xx is a
 * failure. System CAs only in production.
 */

export type HttpsResult = { ok: true; status: number } | { ok: false; status: number | null };
/** `signal` cuts the request at once (the run's end), a failure like no answer. */
export type HttpsTransport = (input: { method: "GET" | "POST"; url: string; body?: string; signal?: AbortSignal }) => Promise<HttpsResult>;

/** Also the time limit of the sink `endpoint` (d9 of 16.18). */
export const HTTPS_TIMEOUT_MS = 10_000;

/** Only tests pass `trust`: an invented self-signed certificate as CA, and a name check that accepts it. */
export function httpsTransport(options: { trust?: { ca: string; checkServerIdentity: typeof checkServerIdentity }; timeoutMs?: number } = {}): HttpsTransport {
  return ({ method, url, body, signal }) =>
    new Promise((done) => {
      const headers: Record<string, string> = body === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) };
      const req = request(url, { method, headers, timeout: options.timeoutMs ?? HTTPS_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }), ...(options.trust ?? {}) }, (res) => {
        res.resume();
        const status = res.statusCode ?? 0;
        done(status >= 200 && status < 300 ? { ok: true, status } : { ok: false, status });
      });
      req.on("timeout", () => req.destroy());
      req.on("error", () => {
        done({ ok: false, status: null });
      });
      req.end(body);
    });
}
