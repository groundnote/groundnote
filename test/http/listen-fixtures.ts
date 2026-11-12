import { type Socket } from "node:net";
import { listen, type Listener } from "../../src/http/listen.js";

export const IDLE_MS = 200;

export const listeners: Listener[] = [];
export const sockets: Socket[] = [];
export async function closeOpened(): Promise<void> {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(listeners.splice(0).map((l) => l.close()));
}

export async function serve(fetch: () => Response, idleMs: number = IDLE_MS): Promise<Listener> {
  const listener = await listen(fetch, "127.0.0.1", 0, idleMs);
  listeners.push(listener);
  return listener;
}

/** Resolves with the server side's socket of the next connection, once it has closed. */
export function serverSocketClosed(listener: Listener): Promise<number> {
  return new Promise((done) => {
    listener.server.once("connection", (socket: Socket) => {
      socket.once("close", () => {
        done(Date.now());
      });
    });
  });
}

export const within = <T>(promise: Promise<T>, ms: number): Promise<T | "open"> =>
  Promise.race([
    promise,
    new Promise<"open">((done) => {
      setTimeout(() => {
        done("open");
      }, ms).unref();
    }),
  ]);
