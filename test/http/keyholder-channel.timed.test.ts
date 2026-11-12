import { afterEach, describe, expect, it } from "vitest";
import { listen, TLS_BOUNDS } from "../../src/http/listen.js";
import { generateChannelTls } from "../../src/keys/channel-tls.js";
import { closedWithin, closeOpened, https, ok, opened, silentSocket, tlsSocket } from "./keyholder-channel-fixtures.js";

/** Deadlines of the channel's TLS listener, in wall time against fixed limits: runs in `timed` (vitest.config.ts). */

afterEach(closeOpened);

describe("bounds of the TLS listener (S1 and the commit check)", () => {
  // Every listener here binds the address its sockets dial: on macOS a listener on "::" with port 0 can share its port
  // with another test's listener on 127.0.0.1 (R10).
  it("refuses the fifth socket of one peer address at once and gives the place back on close", async () => {
    const tls = generateChannelTls(new Date());
    const server = await listen(ok, "127.0.0.1", 0, 60_000, { key: tls.keyPem, cert: tls.certPem });
    opened.push(server);
    expect(server.server.maxConnections).toBe(TLS_BOUNDS.maxConnections);
    const four = await Promise.all([1, 2, 3, 4].map(() => tlsSocket(server.port)));
    expect(await silentSocket(server.port, 1_000)).toBe("closed");
    four[0]?.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const again = await tlsSocket(server.port);
    expect(await closedWithin(again, 300)).toBe(false);
    for (const socket of [...four, again]) socket.destroy();
  });

  it("keeps the global cap behind the cap per peer", async () => {
    const tls = generateChannelTls(new Date());
    const server = await listen(ok, "127.0.0.1", 0, 60_000, { key: tls.keyPem, cert: tls.certPem, bounds: { maxConnections: 2 } });
    opened.push(server);
    const two = [await tlsSocket(server.port), await tlsSocket(server.port)];
    expect(await silentSocket(server.port, 1_000)).toBe("closed");
    for (const socket of two) socket.destroy();
  });

  it("cuts a peer that never finishes its handshake", async () => {
    const tls = generateChannelTls(new Date());
    const quick = await listen(ok, "127.0.0.1", 0, 60_000, { key: tls.keyPem, cert: tls.certPem, bounds: { handshakeTimeoutMs: 200 } });
    opened.push(quick);
    expect(await silentSocket(quick.port, 3_000)).toBe("closed");
  });

  it("closes a socket that finished its handshake and sends no request after the deadline", async () => {
    const tls = generateChannelTls(new Date());
    const server = await listen(ok, "127.0.0.1", 0, 60_000, { key: tls.keyPem, cert: tls.certPem, bounds: { requestDeadlineMs: 300, checkIntervalMs: 100 } });
    opened.push(server);
    const silent = await tlsSocket(server.port);
    expect(await closedWithin(silent, 2_000)).toBe(true);
  });

  it("does not cut a long poll whose request came in time", async () => {
    const tls = generateChannelTls(new Date());
    const slow = async (): Promise<Response> => {
      await new Promise((resolve) => setTimeout(resolve, 900));
      return new Response("done", { status: 200 });
    };
    const server = await listen(slow, "127.0.0.1", 0, 60_000, { key: tls.keyPem, cert: tls.certPem, bounds: { requestDeadlineMs: 300, checkIntervalMs: 100 } });
    opened.push(server);
    expect(await https(server.port, "/keyholder/v1/requests", "GET", {})).toEqual({ status: 200, body: "done" });
  });
});
