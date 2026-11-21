import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HolderClient, pinnedConnect } from "../../src/holder/client.js";
import { HolderError, type HolderConfig } from "../../src/holder/config.js";
import type { DecryptPort } from "../../src/holder/decrypt.js";
import { SPOOL_FILE } from "../../src/holder/event-schema.js";
import { httpsTransport } from "../../src/holder/https.js";
import { INTEGRITY_PATH } from "../../src/holder/integrity-gate.js";
import { firstUse, runHolder } from "../../src/holder/run.js";
import { readSpool } from "../../src/holder/state.js";
import { readStops } from "../../src/holder/stop.js";
import { createKeyholderChannelApp } from "../../src/http/keyholder-channel.js";
import { IDLE_TIMEOUT_MS, listen, type Listener } from "../../src/http/listen.js";
import { generateChannelTls, type ChannelTls } from "../../src/keys/channel-tls.js";
import { jsonLogger } from "../../src/log.js";
import { ChannelPresence, NonceWindow, ReleaseTask, REQUESTS_PATH, SpawnBudget, StrangerChecks } from "../../src/sealed/channel.js";
import type { EpochOut } from "../../src/sealed/chain-store.js";
import { verifySshSignature } from "../../src/sealed/ssh-signature.js";
import { holderId, KEYGEN, sshKey, type SshTestKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";
import { holderConfig } from "./client-fixtures.js";
import type * as Integrity from "../../src/holder/integrity.js";
import type * as Sinks from "../../src/holder/sinks.js";
import { CallerStore } from "../../src/sealed/caller-store.js";
import type { Db } from "../../src/db/connection.js";
import { HolderJournals } from "../../src/sealed/holder-journal.js";
import { EMPTY_HEAD, opsInMemory } from "../support/journals.js";

// `checkIntegrity` as it is, recording the `holderKeys` the running holder hands it (R2 of the review of 4f-1e-2b-2).
const checked = vi.hoisted(() => ({ holderKeys: [] as unknown[] }));
vi.mock("../../src/holder/integrity.js", async (importOriginal) => {
  const original = await importOriginal<typeof Integrity>();
  return {
    ...original,
    checkIntegrity: (input: Integrity.IntegrityInput) => {
      checked.holderKeys.push(input.holderKeys);
      return original.checkIntegrity(input);
    },
  };
});

// `releaseToEndpoint` as it is, unless a test makes it throw something that is no HolderError (R3 of the 4i-6c review).
const failing = vi.hoisted(() => ({ with: null as Error | null }));
vi.mock("../../src/holder/sinks.js", async (importOriginal) => {
  const original = await importOriginal<typeof Sinks>();
  return {
    ...original,
    releaseToEndpoint: (input: Parameters<typeof Sinks.releaseToEndpoint>[0]) => (failing.with === null ? original.releaseToEndpoint(input) : Promise.reject(failing.with)),
  };
});

// The holder's side of the channel (architecture.md §16.14 4d-2) against the host part of 4d-1, on 127.0.0.1 only:
// the listener binds exactly the address the client dials. Invented holder, keys and TLS pair.

const HOLDER = holderId();
let auth: SshTestKey;
/** The holders the host knows, by id, with their `auth_key`. */
const holders = new Map<string, SshTestKey>();
interface TestHolder {
  id: string;
  key: SshTestKey;
}
/**
 * A holder of its own for one run. The host keeps one spawn slot and one presence entry per holder, and a run that a
 * test ends mid-request may still be verified on the host when the next test starts: it holds the slot, so the next
 * run's hello is refused `503 keyholder-busy` (the poll logs that and goes on), and its own hello lands in presence.
 */
function enroll(): TestHolder {
  const holder = { id: holderId(), key: sshKey() };
  holders.set(holder.id, holder.key);
  return holder;
}
let tls: ChannelTls;
let other: ChannelTls;
let host: Listener;
let presence: ChannelPresence;
let reached = 0;
/**
 * The holder the host's store names in an epoch of `acme`: only for it does the integrity route read the report and
 * answer `503 absent`; the invented epoch never pins, so the poll fails and the run goes on.
 */
let named: string | null = null;
function namedEpoch(holder: string): EpochOut {
  return {
    tier: "strict",
    epoch: 1,
    statement: "{}",
    signature: "invented",
    signer_fingerprint: "SHA256:invented",
    signer_role: "online",
    received_at: "2026-11-15T09:00:00.000Z",
    voided_by: null,
    signers: { before: [], after: [] },
    recipients: { before: [], after: [{ holder, kind: "always-on", recipient: "invented", fingerprint: "SHA256:invented" }] },
    confirmations: [],
  };
}
/** What the host hands a request poll: null answers `503 keyholder-busy`. */
let handed: ReleaseTask | null = null;
/** The paths the host was asked, in order. */
const paths: string[] = [];
/** The ops file of the host's journal heads (16.18 4i-4a). */
let journalDb: Db;

function config(pin: string, holder: TestHolder = { id: HOLDER, key: auth }): HolderConfig {
  return holderConfig(holder.id, holder.key, `https://127.0.0.1:${String(host.port)}`, pin);
}

function client(pin: string): HolderClient {
  return new HolderClient({ config: config(pin), keygen: KEYGEN, signEnv: { HOME: tempDir("holder-home-") }, now: () => new Date() });
}

beforeAll(async () => {
  auth = sshKey();
  holders.set(HOLDER, auth);
  tls = generateChannelTls(new Date());
  other = generateChannelTls(new Date());
  presence = new ChannelPresence();
  journalDb = opsInMemory();
  const app = createKeyholderChannelApp({
    gate: {
      instance: "inst-a",
      keygen: KEYGEN,
      holder: (id) => {
        const key = holders.get(id);
        return key === undefined ? undefined : { auth_key: key.publicKey, revoked: false };
      },
      nonces: new NonceWindow(),
      strangers: new StrangerChecks(),
      budget: new SpawnBudget(),
      verify: verifySshSignature,
      now: () => new Date(),
      startedAt: new Date(Date.now() - 1000),
      chainKeys: () => new Set(),
    },
    presence,
    callers: new CallerStore(30_000),
    journals: new HolderJournals(journalDb, jsonLogger(() => undefined)),
    scopes: ["acme"],
    epochs: () => (named === null ? [] : [namedEpoch(named)]),
    scopeDb: () => undefined,
    integrity: { report: () => ({ ok: false, code: "sealed-manifest-report-missing", reason: "absent" }), manifest: () => null },
    log: jsonLogger(() => undefined),
    peer: () => "127.0.0.1",
  });
  host = await listen(
    (request, env) => {
      reached += 1;
      const path = new URL(request.url).pathname;
      paths.push(path);
      // A poll for requests is counted and answered busy at once, so the holder's request loop waits and the hello
      // behind it in the channel's queue is not held for the poll's wait (16.18 4i-6c).
      if (path === REQUESTS_PATH) return handed === null ? Response.json({ error: "keyholder-busy" }, { status: 503 }) : Response.json(handed);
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
    const answer = await client(tls.spki_sha256).request("POST", "/keyholder/v1/hello", { machine: "invented-machine", process: "a".repeat(32), state_id: "b".repeat(32), verify: "on", integrity: "off", release: "off", ...EMPTY_HEAD });
    expect(answer.status).toBe(204);
    expect(presence.list()).toMatchObject([{ holder: HOLDER, machine: "invented-machine", state_id: "b".repeat(32) }]);
    const chains = await client(tls.spki_sha256).request("GET", "/keyholder/v1/chains");
    expect(chains).toEqual({ status: 200, body: { scopes: [] } });
  });

  it("with another pin the socket closes before a byte of the request is sent (fail-closed)", async () => {
    const before = reached;
    const failure = await client(other.spki_sha256)
      .request("POST", "/keyholder/v1/hello", { machine: "m", process: "c".repeat(32), state_id: "d".repeat(32), verify: "on", integrity: "off", release: "off", ...EMPTY_HEAD })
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

  it("the handshake's timeout listener goes with its timer: a later idle timer does not end the socket as a handshake", async () => {
    const socket = await pinnedConnect({ host: "127.0.0.1", port: host.port, pin: tls.spki_sha256 });
    try {
      expect(socket.listenerCount("timeout")).toBe(0);
      const closed = new Promise<Error | undefined>((done) => {
        socket.once("error", done);
        socket.once("close", () => {
          done(undefined);
        });
      });
      socket.setTimeout(50, () => {
        socket.destroy();
      });
      expect(await closed).toBeUndefined();
    } finally {
      socket.destroy();
    }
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

describe("runHolder and the integrity gate against a host without sealed.integrity (R1/S5 of the review of 4f-1e-2a)", () => {
  // The test host answers the route `503 sealed-manifest-report-missing` `absent`, as a host without sealed.integrity does.
  async function runUntil(own: HolderConfig, until: () => void, settleMs = 0): Promise<void> {
    const run = new AbortController();
    const running = runHolder(
      { config: own, signEnv: { HOME: tempDir("holder-run-home-") }, log: jsonLogger(() => undefined), transport: () => Promise.resolve({ ok: true, status: 200 }), now: () => new Date(), uid: process.getuid?.() ?? -1 },
      run.signal,
    );
    try {
      await vi.waitFor(until, { timeout: 30_000, interval: 50 });
      await new Promise((done) => setTimeout(done, settleMs));
    } finally {
      run.abort();
      await running;
    }
  }
  // A holder of its own for each run, so a request of an earlier test still on the host can neither take its spawn slot
  // nor overwrite its presence.
  let holder: TestHolder;
  beforeEach(() => {
    holder = enroll();
    named = holder.id;
  });
  afterAll(() => {
    named = null;
  });
  const holderStops = (dir: string): string[] => [...readStops(dir).stops.values()].flatMap((stop) => (stop?.by === "holder" ? [stop.reason] : []));

  it("with the switch: manifest.json with since, and the stop integrity sealed-manifest-report-missing absent", async () => {
    const own = { ...config(tls.spki_sha256, holder), integrity_gate: true };
    const before = paths.length;
    await runUntil(own, () => {
      expect(holderStops(own.state_dir)).toEqual(["integrity sealed-manifest-report-missing absent"]);
    });
    expect(paths.slice(before)).toContain(INTEGRITY_PATH);
    const file = JSON.parse(readFileSync(join(own.state_dir, "manifest.json"), "utf8")) as Record<string, unknown>;
    expect(file).toMatchObject({ v: 1, seq: null, after_fresh: true });
    expect(typeof file.since).toBe("string");
    // 4f-1e-2b-2 points 1 and 4 (R2 of the review): the own auth_key reaches the check, and the hello says the gate.
    expect(checked.holderKeys.at(-1)).toEqual([holder.key.publicKey]);
    expect(presence.list().find((seen) => seen.holder === holder.id)?.integrity).toBe("on");
  }, 60_000);

  it("without the switch: no request to the route and no manifest.json", async () => {
    const own = config(tls.spki_sha256, holder);
    const before = paths.length;
    await runUntil(
      own,
      () => {
        expect(paths.slice(before)).toContain("/keyholder/v1/chains");
      },
      1_000,
    );
    expect(paths.slice(before)).not.toContain(INTEGRITY_PATH);
    expect(existsSync(join(own.state_dir, "manifest.json"))).toBe(false);
    expect(holderStops(own.state_dir)).toEqual([]);
    expect(presence.list().find((seen) => seen.holder === holder.id)?.integrity).toBe("off");
  }, 60_000);

  it("the hello carries the journal's head, which the host keeps per holder and state_id (16.18 4i-4a, S7)", async () => {
    const own = config(tls.spki_sha256, holder);
    await runUntil(own, () => {
      const stateId = presence.list().find((seen) => seen.holder === holder.id)?.state_id;
      expect(journalDb.prepare("SELECT state_id, channel_lines AS lines, channel_sha256 AS sha256 FROM sealed_holder_journal WHERE holder_id = ?").all(holder.id)).toEqual([{ state_id: stateId, lines: 0, sha256: "0".repeat(64) }]);
    });
  }, 60_000);
});

describe("runHolder and the request poll (16.18 4i-6c, w1, w21)", () => {
  const RELEASE = { caps: { entry: 3, scope: 20 }, endpoints: [] };
  /** Runs the holder until its hello says `release` and its first round ended; the paths it asked meanwhile. */
  async function runUntilHello(own: HolderConfig, decrypt: DecryptPort | undefined, said: "on" | "off"): Promise<string[]> {
    const before = paths.length;
    const run = new AbortController();
    const running = runHolder(
      { config: own, signEnv: { HOME: tempDir("holder-run-home-") }, log: jsonLogger(() => undefined), transport: () => Promise.resolve({ ok: true, status: 200 }), now: () => new Date(), uid: process.getuid?.() ?? -1, ...(decrypt === undefined ? {} : { decrypt }) },
      run.signal,
    );
    try {
      await vi.waitFor(() => {
        expect(presence.list().find((seen) => seen.holder === own.holder)?.release).toBe(said);
        expect(paths.slice(before)).toContain("/keyholder/v1/chains");
        // The poll waits for the holder's one place, so it may go after the round's `chains` (#417).
        if (said === "on") expect(paths.slice(before)).toContain(REQUESTS_PATH);
      }, { timeout: 30_000, interval: 50 });
    } finally {
      run.abort();
      await running;
    }
    return paths.slice(before);
  }
  const notCalled: DecryptPort = () => Promise.reject(new Error("no decryption in this test"));

  it("without the release block no request poll goes out and the hello says release off", async () => {
    const holder = enroll();
    expect(await runUntilHello(config(tls.spki_sha256, holder), notCalled, "off")).not.toContain(REQUESTS_PATH);
  }, 60_000);

  it("with the block but without the own unwrap nothing of release is made: no request poll, the hello says off", async () => {
    const holder = enroll();
    const own = { ...config(tls.spki_sha256, holder), integrity_gate: true, release: RELEASE };
    expect(await runUntilHello(own, undefined, "off")).not.toContain(REQUESTS_PATH);
  }, 60_000);

  it("with the block and the own unwrap the request loop polls and the hello says release on", async () => {
    const holder = enroll();
    const own = { ...config(tls.spki_sha256, holder), integrity_gate: true, release: RELEASE };
    expect(await runUntilHello(own, notCalled, "on")).toContain(REQUESTS_PATH);
  }, 60_000);

  it("a throw of the request loop that is no HolderError ends the run: runHolder rejects with it and the lock is gone (R3)", async () => {
    const holder = enroll();
    const own = { ...config(tls.spki_sha256, holder), integrity_gate: true, release: { ...RELEASE, endpoints: [{ id: "tax-office", url: "https://127.0.0.1:9/inbox", spki_sha256: "a".repeat(64) }] } };
    const failure = new TypeError("invented failure");
    handed = ReleaseTask.parse({
      scope: "acme", release_id: "rel-abcdefabcdef", asked: "groundnote:sealed/acme/s0001", ref: "groundnote:sealed/acme/s0001@1", n: 1, op: "op-aaaaaaaaaaa1", sink: "endpoint:tax-office",
      requester: { grant: "person:1", asserted_by: "host" }, requested_at: "2026-11-05T12:00:00Z", expires_at: "2026-11-05T12:05:00Z", tier: "standard", epoch: 1, blob_sha256: "a".repeat(64), blob: "AAAA",
      operation: { statement: "{}", signature: "invented" }, revocations: [], confirmation: null, valid_until: null, document_date: null, dates: null, maps: [],
    });
    failing.with = failure;
    const never = new AbortController();
    try {
      const running = runHolder({ config: own, signEnv: { HOME: tempDir("holder-run-home-") }, log: jsonLogger(() => undefined), transport: () => Promise.resolve({ ok: true, status: 200 }), now: () => new Date(), uid: process.getuid?.() ?? -1, decrypt: notCalled }, never.signal);
      await expect(running).rejects.toBe(failure);
    } finally {
      handed = null;
      failing.with = null;
    }
    expect(never.signal.aborted).toBe(false);
    expect(existsSync(join(own.state_dir, "lock"))).toBe(false);
  }, 60_000);
});
