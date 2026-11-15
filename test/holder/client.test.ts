import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { HolderClient, pinnedConnect } from "../../src/holder/client.js";
import { HolderError, type HolderConfig } from "../../src/holder/config.js";
import { SPOOL_FILE } from "../../src/holder/event-schema.js";
import { httpsTransport } from "../../src/holder/https.js";
import { firstUse, runHolder } from "../../src/holder/run.js";
import { readSpool } from "../../src/holder/state.js";
import { createKeyholderChannelApp } from "../../src/http/keyholder-channel.js";
import { IDLE_TIMEOUT_MS, listen, type Listener } from "../../src/http/listen.js";
import { generateChannelTls, type ChannelTls } from "../../src/keys/channel-tls.js";
import { jsonLogger } from "../../src/log.js";
import { ChannelPresence, NonceWindow, SpawnBudget } from "../../src/sealed/channel.js";
import { verifySshSignature } from "../../src/sealed/ssh-signature.js";
import { holderId, KEYGEN, sshKey, type SshTestKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";
import { holderConfig } from "./client-fixtures.js";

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
  return holderConfig(HOLDER, auth, `https://127.0.0.1:${String(host.port)}`, pin);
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
    integrity: { report: () => ({ ok: false, code: "sealed-manifest-report-missing", reason: "absent" }), manifest: () => null },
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
    const answer = await client(tls.spki_sha256).request("POST", "/keyholder/v1/hello", { machine: "invented-machine", process: "a".repeat(32), state_id: "b".repeat(32), verify: "on" });
    expect(answer.status).toBe(204);
    expect(presence.list()).toMatchObject([{ holder: HOLDER, machine: "invented-machine", state_id: "b".repeat(32) }]);
    const chains = await client(tls.spki_sha256).request("GET", "/keyholder/v1/chains");
    expect(chains).toEqual({ status: 200, body: { scopes: [] } });
  });

  it("with another pin the socket closes before a byte of the request is sent (fail-closed)", async () => {
    const before = reached;
    const failure = await client(other.spki_sha256)
      .request("POST", "/keyholder/v1/hello", { machine: "m", process: "c".repeat(32), state_id: "d".repeat(32), verify: "on" })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(HolderError);
    expect((failure as HolderError).code).toBe("sealed-channel-key-mismatch");
    expect(reached).toBe(before);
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

describe("runHolder without a usable age (4e-2, R7 of the review)", () => {
  // The holder file's `age` and `identity` are invented paths, so the check fails with sealed-age-missing.
  for (const failUrl of ["https://127.0.0.1:9/ping/invented/fail", undefined]) {
    it(`says verify: off in hello, raises sealed-holder-verify-off with its reason and pings ${failUrl === undefined ? "nothing" : "fail_url"}`, async () => {
      const base = config(tls.spki_sha256);
      const sent: { method: string; url: string; body?: string }[] = [];
      const lines: string[] = [];
      const run = new AbortController();
      const running = runHolder(
        {
          config: { ...base, heartbeat: { deadman_url: base.heartbeat.deadman_url, ...(failUrl === undefined ? {} : { fail_url: failUrl }) } },
          signEnv: { HOME: tempDir("holder-run-home-") },
          log: jsonLogger((line) => lines.push(line)),
          transport: (request) => {
            sent.push({ method: request.method, url: request.url, ...(request.body === undefined ? {} : { body: request.body }) });
            return Promise.resolve({ ok: true, status: 200 });
          },
          now: () => new Date(),
          uid: process.getuid?.() ?? -1,
        },
        run.signal,
      );
      try {
        await vi.waitFor(() => {
          expect(presence.list().find((seen) => seen.holder === HOLDER)?.verify).toBe("off");
          expect(sent.some((request) => request.body?.includes('"code":"sealed-holder-verify-off"') === true)).toBe(true);
        }, { timeout: 30_000, interval: 50 });
      } finally {
        run.abort();
        await running;
      }
      const alarm = sent.map((request) => (request.body === undefined ? null : (JSON.parse(request.body) as { code: string; reason: string | null }))).find((event) => event?.code === "sealed-holder-verify-off");
      expect(alarm?.reason).toBe("sealed-age-missing");
      const pings = sent.filter((request) => request.method === "GET").map((request) => request.url);
      expect(pings).toEqual(failUrl === undefined ? [] : [failUrl]);
      if (failUrl === undefined) expect(lines.join("\n")).toContain('"reason":"verify-off"');
    }, 60_000);
  }
});
