import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { createServer as createTlsServer, type TLSSocket } from "node:tls";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { HolderClient, VERIFY_ANSWER } from "../../src/holder/client.js";
import { generateChannelTls } from "../../src/keys/channel-tls.js";
import { VERIFY_REF_HEADER } from "../../src/sealed/channel.js";
import { holderId, KEYGEN, sshKey, type SshTestKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";
import { holderConfig } from "./client-fixtures.js";

/** The holder's request deadline against a host that drips, in wall time against a fixed limit: runs in `timed` (vitest.config.ts). */

let auth: SshTestKey;
beforeAll(() => {
  auth = sshKey();
});

describe("the holder's channel client (16.14 4d-2)", () => {
  it("a host that drips its answer one byte at a time is cut at the request's deadline (S2)", async () => {
    const drip = generateChannelTls(new Date());
    const timers: NodeJS.Timeout[] = [];
    const slow = createServer({ key: drip.keyPem, cert: drip.certPem }, (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      timers.push(setInterval(() => res.write(" "), 50));
    });
    await new Promise<void>((done) => slow.listen(0, "127.0.0.1", done));
    const port = (slow.address() as AddressInfo).port;
    const dripping = new HolderClient({ config: { ...holderConfig(holderId(), auth, "https://127.0.0.1:9", drip.spki_sha256), host: { url: `https://127.0.0.1:${String(port)}`, channel_spki_sha256: drip.spki_sha256 } }, keygen: KEYGEN, signEnv: { HOME: tempDir("holder-home-") }, now: () => new Date(), deadlineMs: 800 });
    const started = Date.now();
    try {
      await expect(dripping.request("GET", "/keyholder/v1/chains")).rejects.toThrow(/sealed-holder-channel-failed: no complete answer from the host within 800 ms/);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      for (const timer of timers) clearInterval(timer);
      slow.closeAllConnections();
      await new Promise((done) => slow.close(done));
    }
  });

  it("a verify answer that named its task and is cut by the deadline is unread with reason slow, not a failure (5g, S1)", async () => {
    const tls = generateChannelTls(new Date());
    const timers: NodeJS.Timeout[] = [];
    // `/stall` sends the head and a first part, then nothing: the idle timeout cuts it; any other path drips past it.
    const slow = createServer({ key: tls.keyPem, cert: tls.certPem }, (req, res) => {
      res.writeHead(200, { "content-type": "application/json", [VERIFY_REF_HEADER]: "acme/s0001@1" });
      res.write('{"scope":"acme",');
      if (req.url !== "/stall") timers.push(setInterval(() => res.write(" "), 50));
    });
    await new Promise<void>((done) => slow.listen(0, "127.0.0.1", done));
    const port = (slow.address() as AddressInfo).port;
    const client = new HolderClient({ config: { ...holderConfig(holderId(), auth, "https://127.0.0.1:9", tls.spki_sha256), host: { url: `https://127.0.0.1:${String(port)}`, channel_spki_sha256: tls.spki_sha256 } }, keygen: KEYGEN, signEnv: { HOME: tempDir("holder-home-") }, now: () => new Date(), deadlineMs: 2_000, idleMs: 300 });
    const unread = { status: 200, body: null, unread: { verifyRef: "acme/s0001@1", reason: "slow" } };
    try {
      expect(await client.request("GET", "/keyholder/v1/verify", undefined, undefined, VERIFY_ANSWER)).toEqual(unread);
      // The idle timeout cuts it before the deadline: the same `slow` (second review, point 3).
      const started = Date.now();
      expect(await client.request("GET", "/stall", undefined, undefined, VERIFY_ANSWER)).toEqual(unread);
      expect(Date.now() - started).toBeLessThan(2_000);
      // A request that does not read like verify fails as before, header or not (second review, point 2).
      await expect(client.request("GET", "/keyholder/v1/verify")).rejects.toThrow("sealed-holder-channel-failed");
      await expect(client.request("GET", "/stall")).rejects.toThrow("sealed-holder-channel-failed");
      // The run's end is no slow answer: it still fails the request.
      const end = new AbortController();
      const pending = client.request("GET", "/keyholder/v1/verify", undefined, end.signal, VERIFY_ANSWER);
      setTimeout(() => {
        end.abort();
      }, 300);
      await expect(pending).rejects.toThrow("sealed-holder-channel-failed");
    } finally {
      for (const timer of timers) clearInterval(timer);
      slow.closeAllConnections();
      await new Promise((done) => slow.close(done));
    }
  });
});

describe("the holder's one place against a host that never answers (S1 of the #422 review)", () => {
  /**
   * A raw TLS host: each connection gets the head `heads` names for its turn (the last one for all after it), and only
   * a final head ends with a body; a `101` or a `102` without a final answer leaves the socket as the host's last word.
   */
  async function rawHost(heads: readonly string[]): Promise<{ client: HolderClient; close: () => Promise<void> }> {
    const tls = generateChannelTls(new Date());
    const sockets: TLSSocket[] = [];
    let turn = 0;
    const server = createTlsServer({ key: tls.keyPem, cert: tls.certPem, minVersion: "TLSv1.3" }, (socket) => {
      sockets.push(socket);
      const head = heads[Math.min(turn, heads.length - 1)] ?? "";
      turn += 1;
      socket.once("data", () => {
        socket.write(head);
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as AddressInfo).port;
    const client = new HolderClient({ config: { ...holderConfig(holderId(), auth, "https://127.0.0.1:9", tls.spki_sha256), host: { url: `https://127.0.0.1:${String(port)}`, channel_spki_sha256: tls.spki_sha256 } }, keygen: KEYGEN, signEnv: { HOME: tempDir("holder-home-") }, now: () => new Date(), deadlineMs: 800 });
    const close = async (): Promise<void> => {
      for (const socket of sockets) socket.destroy();
      await new Promise((done) => server.close(done));
    };
    return { client, close };
  }

  const ANSWERED = "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n";

  it("a 101 fails the request at once and gives the place to the next request", async () => {
    const host = await rawHost(["HTTP/1.1 101 Switching Protocols\r\nUpgrade: invented\r\nConnection: Upgrade\r\n\r\n", ANSWERED]);
    try {
      const started = Date.now();
      const switched = host.client.request("GET", "/keyholder/v1/chains");
      const next = host.client.request("GET", "/keyholder/v1/integrity");
      await expect(switched).rejects.toThrow("sealed-holder-channel-failed: the host switched protocols");
      expect(await next).toEqual({ status: 204, body: null });
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await host.close();
    }
  });

  it("a 102 followed by silence on an open socket is cut at the deadline, and the place goes to the next request", async () => {
    const host = await rawHost(["HTTP/1.1 102 Processing\r\n\r\n", ANSWERED]);
    try {
      const started = Date.now();
      const stalled = host.client.request("GET", "/keyholder/v1/chains");
      const next = host.client.request("GET", "/keyholder/v1/integrity");
      await expect(stalled).rejects.toThrow("no complete answer from the host within 800 ms");
      expect(await next).toEqual({ status: 204, body: null });
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await host.close();
    }
  });

  it("a request whose run ended while it waited for the place is not signed or sent", async () => {
    const host = await rawHost(["HTTP/1.1 102 Processing\r\n\r\n", ANSWERED]);
    try {
      const signing = vi.spyOn(host.client, "signed");
      const stalled = host.client.request("GET", "/keyholder/v1/chains");
      const end = new AbortController();
      const waiting = host.client.request("GET", "/keyholder/v1/integrity", undefined, end.signal);
      end.abort(new Error("invented run end"));
      await expect(stalled).rejects.toThrow("sealed-holder-channel-failed");
      await expect(waiting).rejects.toThrow("invented run end");
      // Only the stalled request was signed: the one whose run ended in the wait spawned no `ssh-keygen` (R5).
      expect(signing.mock.calls.map(([, path]) => path)).toEqual(["/keyholder/v1/chains"]);
    } finally {
      await host.close();
    }
  });
});
