import { get, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { IDLE_TIMEOUT_MS, listen, type Listener } from "../../src/http/listen.js";

/** D430: an answer that makes no progress ends its connection after one or two idle times; one that moves stays open. */

const IDLE_MS = 200;

const listeners: Listener[] = [];
const sockets: Socket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(listeners.splice(0).map((l) => l.close()));
});

async function serve(fetch: () => Response, idleMs: number = IDLE_MS): Promise<Listener> {
  const listener = await listen(fetch, "127.0.0.1", 0, idleMs);
  listeners.push(listener);
  return listener;
}

/** Resolves with the server side's socket of the next connection, once it has closed. */
function serverSocketClosed(listener: Listener): Promise<number> {
  return new Promise((done) => {
    listener.server.once("connection", (socket: Socket) => {
      socket.once("close", () => {
        done(Date.now());
      });
    });
  });
}

const within = <T>(promise: Promise<T>, ms: number): Promise<T | "open"> =>
  Promise.race([
    promise,
    new Promise<"open">((done) => {
      setTimeout(() => {
        done("open");
      }, ms).unref();
    }),
  ]);

describe("idle timeout of the public listener", () => {
  it("is 60 s by default", async () => {
    const listener = await listen(() => new Response("ok"), "127.0.0.1", 0);
    listeners.push(listener);
    expect((listener.server as Server).timeout).toBe(IDLE_TIMEOUT_MS);
    expect(IDLE_TIMEOUT_MS).toBe(60_000);
  });

  it("ends the connection of a client that does not read a large answer", async () => {
    const answer = new Uint8Array(32 * 1024 * 1024);
    const listener = await serve(() => new Response(answer));
    const closed = serverSocketClosed(listener);
    const client = connect(listener.port, "127.0.0.1");
    sockets.push(client);
    const started = Date.now();
    client.on("connect", () => {
      client.write("GET /large HTTP/1.1\r\nhost: groundnote.example\r\n\r\n");
      client.pause();
    });
    client.on("error", () => undefined);

    const at = await within(closed, 3_000);

    // Node's first check after the write compares with the whole write, which moved on, so it takes one or two idle times.
    expect(at).not.toBe("open");
    expect((at as number) - started).toBeGreaterThanOrEqual(IDLE_MS - 20);
    expect((at as number) - started).toBeLessThan(2 * IDLE_MS + 500);
    const open = await new Promise<number>((done, failed) => {
      listener.server.getConnections((error, count) => {
        if (error === null) done(count);
        else failed(error);
      });
    });
    expect(open).toBe(0);
  });

  it("gives a slow but steady reader the whole answer, past several idle times", { timeout: 15_000 }, async () => {
    // The kernel frees the window in steps (about 290 KiB on macOS loopback), so the idle time here is several
    // steps of this reader long; 64 KiB per 20 ms makes the server's one large write last about four of them.
    const idleMs = 500;
    const size = 8 * 1024 * 1024;
    const answer = new Uint8Array(size).fill(7);
    const listener = await serve(() => new Response(answer), idleMs);
    const started = Date.now();

    const received = await new Promise<number>((done, failed) => {
      get({ host: "127.0.0.1", port: listener.port, path: "/large", agent: false }, (res) => {
        let total = 0;
        let sinceResume = 0;
        const tick = setInterval(() => {
          sinceResume = 0;
          res.resume();
        }, 20);
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          sinceResume += chunk.length;
          if (sinceResume >= 64 * 1024) res.pause();
        });
        res.on("end", () => {
          clearInterval(tick);
          done(total);
        });
        res.on("error", (error) => {
          clearInterval(tick);
          failed(error);
        });
      }).on("error", failed);
    });

    expect(received).toBe(size);
    expect(Date.now() - started).toBeGreaterThan(3 * idleMs);
  });

  it("keeps a stream open while it sends within the idle time", async () => {
    let timer: NodeJS.Timeout | undefined;
    const listener = await serve(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              let sent = 0;
              timer = setInterval(() => {
                controller.enqueue(new TextEncoder().encode("keepalive\n"));
                sent += 1;
                if (sent === 20) {
                  clearInterval(timer);
                  controller.close();
                }
              }, 50);
            },
          }),
        ),
    );
    const started = Date.now();

    const text = await (await fetch(`http://127.0.0.1:${String(listener.port)}/stream`)).text();

    expect(text.split("\n").filter((line) => line === "keepalive")).toHaveLength(20);
    expect(Date.now() - started).toBeGreaterThan(4 * IDLE_MS);
  });

  it("ends a stream that stays silent for longer than the idle time", async () => {
    let timer: NodeJS.Timeout | undefined;
    const listener = await serve(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("first\n"));
              timer = setTimeout(() => {
                controller.enqueue(new TextEncoder().encode("late\n"));
                controller.close();
              }, 5 * IDLE_MS);
            },
            cancel() {
              clearTimeout(timer);
            },
          }),
        ),
    );

    const response = await fetch(`http://127.0.0.1:${String(listener.port)}/stream`);

    await expect(response.text()).rejects.toThrow();
    clearTimeout(timer);
  });
});
