import { connect } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { closeOpened, IDLE_MS, serve, serverSocketClosed, sockets, within } from "./listen-fixtures.js";

/** The idle timeout against a client that stops reading, timed against a fixed limit: runs in `timed` (vitest.config.ts). */

afterEach(closeOpened);

describe("idle timeout of the public listener", () => {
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
});
