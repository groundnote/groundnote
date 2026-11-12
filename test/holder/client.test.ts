import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HolderClient, pinnedConnect } from "../../src/holder/client.js";
import { HolderError, type HolderConfig } from "../../src/holder/config.js";
import { SPOOL_FILE } from "../../src/holder/event-schema.js";
import { httpsTransport } from "../../src/holder/https.js";
import { firstUse } from "../../src/holder/run.js";
import { readSpool } from "../../src/holder/state.js";
import { createKeyholderChannelApp } from "../../src/http/keyholder-channel.js";
import { IDLE_TIMEOUT_MS, listen, type Listener } from "../../src/http/listen.js";
import { generateChannelTls, type ChannelTls } from "../../src/keys/channel-tls.js";
import { jsonLogger } from "../../src/log.js";
import { ChannelPresence, NonceWindow, SpawnBudget } from "../../src/sealed/channel.js";
import { verifySshSignature } from "../../src/sealed/ssh-signature.js";
import { holderId, KEYGEN, sshKey, type SshTestKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";

// The holder's side of the channel (architecture.md §16.14 4d-2) against the host part of 4d-1, on 127.0.0.1 only:
// the listener binds exactly the address the client dials. Invented holder, keys and TLS pair.

const HOLDER = holderId();
let auth: SshTestKey;
let tls: ChannelTls;
let other: ChannelTls;
let host: Listener;
let presence: ChannelPresence;
let reached = 0;

function config(pin: string): HolderConfig {
  return {
    instance: "inst-a",
    holder: HOLDER,
    kind: "always-on",
    host: { url: `https://127.0.0.1:${String(host.port)}`, channel_spki_sha256: pin },
    auth_key: auth.path,
    signing_key: auth.path,
    ssh_keygen: KEYGEN,
    state_dir: join(tempDir("holder-client-"), "state"),
    heartbeat: { deadman_url: "https://127.0.0.1:9/ping" },
    notifier_url: "https://127.0.0.1:9/events",
  };
}

function client(pin: string): HolderClient {
  return new HolderClient({ config: config(pin), keygen: KEYGEN, signEnv: { HOME: tempDir("holder-home-") }, now: () => new Date() });
}

beforeAll(async () => {
  auth = sshKey();
  tls = generateChannelTls(new Date());
  other = generateChannelTls(new Date());
  presence = new ChannelPresence();
  const app = createKeyholderChannelApp({
    gate: {
      instance: "inst-a",
      keygen: KEYGEN,
      holder: (id) => (id === HOLDER ? { auth_key: auth.publicKey, revoked: false } : undefined),
      nonces: new NonceWindow(),
      budget: new SpawnBudget(),
      verify: verifySshSignature,
      now: () => new Date(),
      startedAt: new Date(Date.now() - 1000),
      chainKeys: () => new Set(),
    },
    presence,
    scopes: [],
    epochs: () => [],
    scopeDb: () => undefined,
    log: jsonLogger(() => undefined),
    peer: () => "127.0.0.1",
  });
  host = await listen(
    (request, env) => {
      reached += 1;
      return app.fetch(request, env);
    },
    "127.0.0.1",
    0,
    IDLE_TIMEOUT_MS,
    { key: tls.keyPem, cert: tls.certPem },
  );
});

afterAll(async () => {
  await host.close();
});

describe("the holder's channel client (16.14 4d-2)", () => {
  it("with the pinned SPKI it says hello and the host's channel authenticates it", async () => {
    const answer = await client(tls.spki_sha256).request("POST", "/keyholder/v1/hello", { machine: "invented-machine", process: "a".repeat(32), state_id: "b".repeat(32) });
    expect(answer.status).toBe(204);
    expect(presence.list()).toMatchObject([{ holder: HOLDER, machine: "invented-machine", state_id: "b".repeat(32) }]);
    const chains = await client(tls.spki_sha256).request("GET", "/keyholder/v1/chains");
    expect(chains).toEqual({ status: 200, body: { scopes: [] } });
  });

  it("with another pin the socket closes before a byte of the request is sent (fail-closed)", async () => {
    const before = reached;
    const failure = await client(other.spki_sha256)
      .request("POST", "/keyholder/v1/hello", { machine: "m", process: "c".repeat(32), state_id: "d".repeat(32) })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(HolderError);
    expect((failure as HolderError).code).toBe("sealed-channel-key-mismatch");
    expect(reached).toBe(before);
  });

  it("a host that drips its answer one byte at a time is cut at the request's deadline (S2)", async () => {
    const drip = generateChannelTls(new Date());
    const timers: NodeJS.Timeout[] = [];
    const slow = createServer({ key: drip.keyPem, cert: drip.certPem }, (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      timers.push(setInterval(() => res.write(" "), 50));
    });
    await new Promise<void>((done) => slow.listen(0, "127.0.0.1", done));
    const port = (slow.address() as AddressInfo).port;
    const dripping = new HolderClient({ config: { ...config(drip.spki_sha256), host: { url: `https://127.0.0.1:${String(port)}`, channel_spki_sha256: drip.spki_sha256 } }, keygen: KEYGEN, signEnv: { HOME: tempDir("holder-home-") }, now: () => new Date(), deadlineMs: 800 });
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

  it("first use in a new state_dir spools the event of the fresh state, also when it fails after (S3)", async () => {
    const own = config(tls.spki_sha256);
    const runtime = { config: own, signEnv: { HOME: tempDir("holder-home-") }, log: jsonLogger(() => undefined), transport: httpsTransport(), now: () => new Date(), uid: process.getuid?.() ?? -1 };
    await expect(firstUse(runtime, "acme", () => undefined)).rejects.toThrow("sealed-first-use-mismatch");
    expect(readSpool(own.state_dir, SPOOL_FILE).map((line) => (JSON.parse(line) as { code: string }).code)).toEqual(["sealed-holder-fresh"]);
  });

  it("the pin is the SHA-256 of the SPKI DER that keyholder channel init prints", async () => {
    const socket = await pinnedConnect({ host: "127.0.0.1", port: host.port, pin: tls.spki_sha256 });
    socket.destroy();
    await expect(pinnedConnect({ host: "127.0.0.1", port: host.port, pin: "0".repeat(64) })).rejects.toThrow("sealed-channel-key-mismatch");
  });
});
