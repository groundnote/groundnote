import { afterEach, describe, expect, it } from "vitest";
import { listen } from "../../src/http/listen.js";
import { generateChannelTls } from "../../src/keys/channel-tls.js";
import { closedWithin, closeOpened, https, ok, opened, silentSocket, tlsSocket } from "./keyholder-channel-fixtures.js";

/** Deadlines of the channel's TLS listener, in wall time against fixed limits: runs in `timed` (vitest.config.ts). */

afterEach(closeOpened);

describe("bounds of the TLS listener (S1 and the commit check)", () => {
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
