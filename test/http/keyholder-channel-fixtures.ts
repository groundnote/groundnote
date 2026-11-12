import { request } from "node:https";
import { connect as tcpConnect } from "node:net";
import { connect, type TLSSocket } from "node:tls";
import type { Listener } from "../../src/http/listen.js";

/** Listeners and sockets of the keyholder channel tests, on loopback. */

export const opened: Listener[] = [];

export async function closeOpened(): Promise<void> {
  for (const listener of opened.splice(0)) await listener.close();
}


export function https(port: number, path: string, method: string, headers: Record<string, string>, body = ""): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers, rejectUnauthorized: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}


/** Resolves "closed" when the server ends a raw TCP socket that never starts a handshake, "open" if it is still up after `waitMs`. */
export function silentSocket(port: number, waitMs: number): Promise<"closed" | "open"> {
  return new Promise((resolve) => {
    const socket = tcpConnect({ host: "127.0.0.1", port });
    // Read, as in closedWithin: a socket nobody reads can miss the server's FIN.
    socket.resume();
    const timer = setTimeout(() => {
      socket.destroy();
      resolve("open");
    }, waitMs);
    socket.on("close", () => {
      clearTimeout(timer);
      resolve("closed");
    });
    socket.on("error", () => undefined);
  });
}


export function tlsSocket(port: number, host = "127.0.0.1"): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, rejectUnauthorized: false }, () => {
      resolve(socket);
    });
    socket.once("error", reject);
  });
}


/**
 * Whether the server ends `socket` within `ms`. The socket reads what comes: a socket nobody reads sees the server's
 * FIN only once its buffered data is consumed, and then no close ever comes. Without reading, 5 of 6 runs of 80 silent
 * sockets each had one that the server had destroyed after 300 ms and that still looked open 3 s later.
 */
export function closedWithin(socket: TLSSocket, ms: number): Promise<boolean> {
  socket.resume();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve(false);
    }, ms);
    socket.once("close", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}


export const ok = (): Response => new Response(null, { status: 204 });

