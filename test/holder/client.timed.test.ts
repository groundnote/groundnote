import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { beforeAll, describe, expect, it } from "vitest";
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
