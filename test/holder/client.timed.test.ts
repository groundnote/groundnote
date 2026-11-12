import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { beforeAll, describe, expect, it } from "vitest";
import { HolderClient } from "../../src/holder/client.js";
import { generateChannelTls } from "../../src/keys/channel-tls.js";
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
});
