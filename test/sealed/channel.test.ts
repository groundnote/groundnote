import { randomBytes } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { privateListenAddress } from "../../src/config/sealed.js";
import { createKeyholderChannelApp } from "../../src/http/keyholder-channel.js";
import { jsonLogger } from "../../src/log.js";
import { canonicalJson } from "../../src/sealed/chain.js";
import { chainKeys, type EpochOut } from "../../src/sealed/chain-store.js";
import type { ReportRead } from "../../src/sealed/integrity-report.js";
import type { StoredManifest } from "../../src/sealed/manifest-store.js";
import {
  CHANNEL_MESSAGE_HEADER,
  CHANNEL_SIGNATURE_HEADER,
  ChannelPresence,
  NonceWindow,
  sameMachineSignal,
  sha256Hex,
  SpawnBudget, StrangerChecks,
  type ChannelGate,
  type ChannelHolder,
  type HolderPresence,
} from "../../src/sealed/channel.js";
import { SEALED_CHANNEL_NAMESPACE, SEALED_ENROLL_NAMESPACE, verifySshSignature } from "../../src/sealed/ssh-signature.js";
import { sshKeyBlob, type IntegrityReport } from "../../src/sealed/statements.js";
import { holderId, KEYGEN, sshKey, sshSign, type SshTestKey } from "../helpers/sealed-keys.js";
import { REPORT_VALUES } from "../support/integrity.js";
import { chainKeys as testChainKeys, strictSet } from "../support/sealed-chain.js";
import { CallerStore } from "../../src/sealed/caller-store.js";
import { EMPTY_HEAD, opsInMemory, testJournals } from "../support/journals.js";

// Invented holders and keys only (AGENTS.md); X25519 and ed25519 test keys, never a Secure Enclave key (16.9).
const NOW = new Date("2026-11-12T10:00:00.000Z");
const A = holderId();
const B = holderId();
const C = holderId();
const REVOKED = holderId();
const UNKNOWN = holderId();
let keyA: SshTestKey;
let keyB: SshTestKey;
let keyC: SshTestKey;

beforeAll(() => {
  keyA = sshKey();
  keyB = sshKey();
  keyC = sshKey("ecdsa");
});

function epoch(scope: string, n: number, holders: readonly string[], receivedAt: string, confirmedAt: readonly string[] = []): EpochOut {
  const recipients = holders.map((holder) => ({ holder, kind: "always-on", recipient: `age1${scope}${String(n)}`, fingerprint: "0".repeat(64) }));
  return {
    tier: "strict",
    epoch: n,
    statement: `{"scope":"${scope}","epoch":${String(n)}}`,
    signature: `sig-${scope}-${String(n)}`,
    signer_fingerprint: "SHA256:invented",
    signer_role: "online",
    received_at: receivedAt,
    voided_by: null,
    signers: { before: [], after: [] },
    recipients: { before: [], after: recipients },
    confirmations: confirmedAt.map((at) => ({ holder: holders[0] ?? "", statement: "{}", signature: "sig", received_at: at })),
  };
}

const EPOCHS: Record<string, EpochOut[]> = {
  acme: [epoch("acme", 1, [A], "2026-11-01T00:00:00.000Z"), epoch("acme", 2, [A, B], "2026-11-10T00:00:00.000Z")],
  other: [epoch("other", 1, [B], "2026-11-02T00:00:00.000Z", ["2026-11-11T00:00:00.000Z"])],
};

function harness(verifyGate?: Promise<void>, startedAt: Date = new Date(NOW.getTime() - 60 * 60_000), inChain: readonly string[] = [], brokenStore = false) {
  const asked: string[] = [];
  const spawns: (readonly string[])[] = [];
  const chainReads = { count: 0 };
  const holders = new Map<string, ChannelHolder>([
    [A, { auth_key: keyA.publicKey, revoked: false }],
    [B, { auth_key: keyB.publicKey, revoked: false }],
    [C, { auth_key: keyC.publicKey, revoked: false }],
    [REVOKED, { auth_key: keyA.publicKey, revoked: true }],
  ]);
  const clock = { now: NOW };
  const from: { peer: string | null } = { peer: "10.0.0.7" };
  const gate: ChannelGate = {
    instance: "inst-a",
    keygen: KEYGEN,
    holder: (id) => {
      asked.push(id);
      return holders.get(id);
    },
    nonces: new NonceWindow(),
    strangers: new StrangerChecks(),
    budget: new SpawnBudget(),
    verify: async (input) => {
      spawns.push(input.signers);
      await verifyGate;
      return verifySshSignature(input);
    },
    now: () => clock.now,
    startedAt,
    chainKeys: () => {
      chainReads.count += 1;
      return new Set(inChain.map((key) => sshKeyBlob(key).toString("base64")));
    },
  };
  const presence = new ChannelPresence();
  const logs: string[] = [];
  const epochs = (scope: string): EpochOut[] => {
    if (scope === "other" && brokenStore) throw new Error(`invented failure in ${scope} at /srv/secret/path`);
    return EPOCHS[scope] ?? [];
  };
  const integrity = { reads: 0, read: { ok: false, code: "sealed-manifest-report-missing", reason: "absent" } as ReportRead, manifest: null as StoredManifest | null };
  const channelIntegrity = { report: () => { integrity.reads += 1; return integrity.read; }, manifest: () => { integrity.reads += 1; return integrity.manifest; } };
  const journalDb = opsInMemory();
  const log = jsonLogger((line) => logs.push(line));
  const app = createKeyholderChannelApp({ gate, presence, scopes: ["acme", "other"], epochs, scopeDb: () => undefined, peer: () => from.peer, callers: new CallerStore(30_000), journals: testJournals(log, journalDb), integrity: channelIntegrity, log });
  return { app, gate, asked, spawns, presence, clock, from, logs, chainReads, integrity, journalDb };
}

interface Signed {
  bytes: Buffer;
  headers: Record<string, string>;
}

function signed(key: SshTestKey, fields: Record<string, unknown>, namespace: string = SEALED_CHANNEL_NAMESPACE): Signed {
  const message = {
    v: 1,
    instance: "inst-a",
    method: "GET",
    path: "/keyholder/v1/chains",
    body_sha256: sha256Hex(new Uint8Array()),
    at: NOW.toISOString(),
    nonce: randomBytes(32).toString("hex"),
    ...fields,
  };
  const bytes = Buffer.from(canonicalJson(message), "utf8");
  const signature = sshSign(key, namespace, bytes);
  return { bytes, headers: { [CHANNEL_MESSAGE_HEADER]: bytes.toString("base64"), [CHANNEL_SIGNATURE_HEADER]: Buffer.from(signature, "utf8").toString("base64") } };
}

const HELLO = JSON.stringify({ machine: "machine-holder-1", process: "a".repeat(32), state_id: "b".repeat(32), verify: "on", integrity: "off", release: "off", ...EMPTY_HEAD });

describe("key-holder channel (16.14 4d-1)", () => {
  it("serves a holder the stored sets and confirmations of exactly the scopes whose chains name it", async () => {
    const h = harness();
    const forA = await h.app.request("/keyholder/v1/chains", { headers: signed(keyA, { holder: A }).headers });
    expect(forA.status).toBe(200);
    const bodyA = (await forA.json()) as { scopes: { scope: string; epochs: { epoch: number }[] }[] };
    expect(bodyA.scopes.map((s) => s.scope)).toEqual(["acme"]);
    expect(bodyA.scopes[0]?.epochs.map((e) => e.epoch)).toEqual([1, 2]);
    const forC = await h.app.request("/keyholder/v1/chains", { headers: signed(keyC, { holder: C }).headers });
    expect(await forC.json()).toEqual({ scopes: [] });
  });

  it("`since` keeps epochs received or confirmed after it", async () => {
    const h = harness();
    const path = "/keyholder/v1/chains?since=2026-11-05T00:00:00.000Z";
    const answer = await h.app.request(path, { headers: signed(keyB, { holder: B, path }).headers });
    const body = (await answer.json()) as { scopes: { scope: string; epochs: { epoch: number }[] }[] };
    expect(body.scopes.map((s) => [s.scope, s.epochs.map((e) => e.epoch)])).toEqual([["acme", [2]], ["other", [1]]]);
  });

  it("refuses an enrollment signature replayed on the channel, and a channel signature at enroll finish (D425 S3)", async () => {
    const h = harness();
    const enroll = await h.app.request("/keyholder/v1/chains", { headers: signed(keyA, { holder: A }, SEALED_ENROLL_NAMESPACE).headers });
    expect(enroll.status).toBe(401);
    expect(await enroll.json()).toEqual({ error: "keyholder-auth" });
    const channel = signed(keyA, { holder: A });
    const signature = Buffer.from(channel.headers[CHANNEL_SIGNATURE_HEADER] ?? "", "base64").toString("utf8");
    const atFinish = await verifySshSignature({ keygen: KEYGEN, namespace: SEALED_ENROLL_NAMESPACE, message: channel.bytes, signature, signers: [keyA.publicKey] });
    expect(atFinish).toEqual({ ok: false, code: "sealed-signature-invalid" });
  });

  it("checks a message naming holder A against A's auth_key only, never looking a holder up by the signing key", async () => {
    const h = harness();
    const answer = await h.app.request("/keyholder/v1/chains", { headers: signed(keyB, { holder: A }).headers });
    expect(answer.status).toBe(401);
    expect(h.asked).toEqual([A]);
    expect(h.spawns).toEqual([[keyA.publicKey]]);
  });

  it("refuses a signed message replayed with another method, path, query, body or instance, without a spawn", async () => {
    const h = harness();
    const get = signed(keyA, { holder: A });
    expect((await h.app.request("/keyholder/v1/chains", { method: "POST", headers: get.headers })).status).toBe(401);
    expect((await h.app.request("/keyholder/v1/hello", { headers: get.headers })).status).toBe(401);
    expect((await h.app.request("/keyholder/v1/chains?since=2026-11-01T00:00:00.000Z", { headers: get.headers })).status).toBe(401);
    const hello = signed(keyA, { holder: A, method: "POST", path: "/keyholder/v1/hello", body_sha256: sha256Hex(Buffer.from(HELLO)) });
    const otherBody = HELLO.replace("machine-holder-1", "machine-holder-2");
    expect((await h.app.request("/keyholder/v1/hello", { method: "POST", headers: hello.headers, body: otherBody })).status).toBe(401);
    const foreign = signed(keyA, { holder: A, instance: "inst-b" });
    expect((await h.app.request("/keyholder/v1/chains", { headers: foreign.headers })).status).toBe(401);
    expect(h.spawns).toEqual([]);
  });

  it("refuses a message dated before the service started, within the window too, without a spawn (S3)", async () => {
    const h = harness(undefined, new Date(NOW.getTime() - 60_000));
    const before = new Date(NOW.getTime() - 60_000 - 1).toISOString();
    expect((await h.app.request("/keyholder/v1/chains", { headers: signed(keyA, { holder: A, at: before }).headers })).status).toBe(401);
    expect(h.spawns).toEqual([]);
    const atStart = new Date(NOW.getTime() - 60_000).toISOString();
    expect((await h.app.request("/keyholder/v1/chains", { headers: signed(keyA, { holder: A, at: atStart }).headers })).status).toBe(200);
  });

  it("refuses a holder whose auth_key stands in a chain as a signing or signer key, without a spawn", async () => {
    const h = harness(undefined, undefined, [keyA.publicKey]);
    expect((await h.app.request("/keyholder/v1/chains", { headers: signed(keyA, { holder: A }).headers })).status).toBe(401);
    expect(h.spawns).toEqual([]);
    expect((await h.app.request("/keyholder/v1/chains", { headers: signed(keyB, { holder: B }).headers })).status).toBe(200);
  });

  it("reads no chain for a message that fails a cheaper check: stale, replayed or without a place", async () => {
    let open = (): void => undefined;
    const h = harness(new Promise((resolve) => (open = resolve)), undefined, [keyC.publicKey]);
    const stale = new Date(NOW.getTime() - 5 * 60_000 - 1).toISOString();
    expect((await h.app.request("/keyholder/v1/chains", { headers: signed(keyA, { holder: A, at: stale }).headers })).status).toBe(401);
    expect(h.chainReads.count).toBe(0);
    const first = h.app.request("/keyholder/v1/chains", { headers: signed(keyA, { holder: A }).headers });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.chainReads.count).toBe(1);
    expect((await h.app.request("/keyholder/v1/chains", { headers: signed(keyA, { holder: A }).headers })).status).toBe(503);
    expect(h.chainReads.count).toBe(1);
    open();
    expect((await first).status).toBe(200);
  });

  it("collects the keys a chain shows: signers and each holder's signing_key", async () => {
    const keys = await testChainKeys();
    const set = strictSet(keys, 1);
    const stored: EpochOut = { ...epoch("acme", 1, [], "2026-11-01T00:00:00.000Z"), statement: canonicalJson(set) };
    const found = chainKeys([stored]);
    for (const key of [keys.online.publicKey, keys.recovery.publicKey, keys.interactiveKey.publicKey]) expect(found.has(sshKeyBlob(key).toString("base64"))).toBe(true);
    expect(found.has(sshKeyBlob(keyA.publicKey).toString("base64"))).toBe(false);
    expect(chainKeys([{ ...stored, statement: "not json" }]).size).toBe(0);
  });

  it("answers a fault as JSON 500 internal and logs only its class and a request id (R2)", async () => {
    const h = harness(undefined, undefined, [], true);
    const answer = await h.app.request("/keyholder/v1/chains", { headers: signed(keyA, { holder: A }).headers });
    expect(answer.status).toBe(500);
    const body = (await answer.json()) as { error: string; message: string };
    expect(body.error).toBe("internal");
    const line = JSON.parse(h.logs.at(-1) ?? "{}") as Record<string, unknown>;
    expect(line).toMatchObject({ event: "keyholder-channel-internal", name: "Error", level: "error" });
    expect(body.message).toBe(`request ${String(line.request_id)}`);
    expect(h.logs.join("")).not.toContain("/srv/secret/path");
  });

  it("refuses a body over 64 KiB with 413, with and without Content-Length, before any check of the message (R3)", async () => {
    const h = harness();
    const big = "x".repeat(64 * 1024 + 1);
    const headers = signed(keyA, { holder: A, method: "POST", path: "/keyholder/v1/hello", body_sha256: sha256Hex(Buffer.from(big)) }).headers;
    const sized = await h.app.request("/keyholder/v1/hello", { method: "POST", headers, body: big });
    expect([sized.status, await sized.json()]).toEqual([413, { error: "payload-too-large" }]);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 65; i++) controller.enqueue(new Uint8Array(1024).fill(120));
        controller.close();
      },
    });
    const chunked = await h.app.request("/keyholder/v1/hello", { method: "POST", headers, body: stream, duplex: "half" });
    expect([chunked.status, await chunked.json()]).toEqual([413, { error: "payload-too-large" }]);
    expect(h.spawns).toEqual([]);
    expect(h.asked).toEqual([]);
  });

  it("refuses signed bytes that are not the canonical form, without a spawn", async () => {
    const h = harness();
    const message = { v: 1, holder: A, instance: "inst-a", method: "GET", path: "/keyholder/v1/chains", body_sha256: sha256Hex(new Uint8Array()), at: NOW.toISOString(), nonce: "c".repeat(64) };
    const bytes = Buffer.from(JSON.stringify(message), "utf8");
    const headers = { [CHANNEL_MESSAGE_HEADER]: bytes.toString("base64"), [CHANNEL_SIGNATURE_HEADER]: Buffer.from(sshSign(keyA, SEALED_CHANNEL_NAMESPACE, bytes), "utf8").toString("base64") };
    expect((await h.app.request("/keyholder/v1/chains", { headers })).status).toBe(401);
    expect(h.spawns).toEqual([]);
  });

  it("refuses an unknown, revoked, stale, future or replayed message without a spawn", async () => {
    const h = harness();
    const late = new Date(NOW.getTime() - 5 * 60_000 - 1).toISOString();
    const early = new Date(NOW.getTime() + 5 * 60_000 + 1).toISOString();
    for (const fields of [{ holder: UNKNOWN }, { holder: REVOKED }, { holder: A, at: late }, { holder: A, at: early }]) {
      const answer = await h.app.request("/keyholder/v1/chains", { headers: signed(keyA, fields).headers });
      expect(answer.status).toBe(401);
      expect(await answer.json()).toEqual({ error: "keyholder-auth" });
    }
    expect(h.spawns).toEqual([]);
    const once = signed(keyA, { holder: A });
    expect((await h.app.request("/keyholder/v1/chains", { headers: once.headers })).status).toBe(200);
    expect((await h.app.request("/keyholder/v1/chains", { headers: once.headers })).status).toBe(401);
    expect(h.spawns).toHaveLength(1);
  });

  it("gives one check per key at a time and a fixed number per instance; a message without a place gets 503", async () => {
    const budget = new SpawnBudget(2);
    const releaseA = budget.acquire(A);
    expect(releaseA).not.toBeNull();
    expect(budget.acquire(A)).toBeNull();
    expect(budget.acquire(B)).not.toBeNull();
    expect(budget.acquire(C)).toBeNull();
    releaseA?.();
    expect(budget.acquire(C)).not.toBeNull();

    let open = (): void => undefined;
    const h = harness(new Promise((resolve) => (open = resolve)));
    const first = h.app.request("/keyholder/v1/chains", { headers: signed(keyA, { holder: A }).headers });
    const second = await h.app.request("/keyholder/v1/chains", { headers: signed(keyA, { holder: A }).headers });
    expect(second.status).toBe(503);
    expect(await second.json()).toEqual({ error: "keyholder-busy" });
    open();
    expect((await first).status).toBe(200);
  });

  describe("no place of a holder for a message from another address before its signature holds (#424)", () => {
    const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

    it("a wrongly signed message naming an active holder holds no place of it: the holder's own request is not busy", async () => {
      let open = (): void => undefined;
      const h = harness(new Promise((resolve) => (open = resolve)));
      h.presence.contact(A, "10.0.0.7", h.clock.now);
      h.from.peer = "10.0.0.9";
      const forged = h.app.request("/keyholder/v1/chains", { headers: signed(keyB, { holder: A }).headers });
      await tick();
      h.from.peer = "10.0.0.7";
      const own = h.app.request("/keyholder/v1/chains", { headers: signed(keyA, { holder: A }).headers });
      await tick();
      open();
      expect((await own).status).toBe(200);
      expect((await forged).status).toBe(401);
      expect(h.presence.busyCount(A, h.clock.now)).toEqual({ window: 0, reseal: 0, second_poll: 0 });
    });

    it("strangers at many addresses of one /64 and at other addresses take two checks at most, never the holders' (S1)", async () => {
      let open = (): void => undefined;
      const h = harness(new Promise((resolve) => (open = resolve)));
      h.presence.contact(A, "10.0.0.7", h.clock.now);
      h.presence.contact(B, "10.0.0.8", h.clock.now);
      const held: (Response | Promise<Response>)[] = [];
      for (const peer of ["fd00:1:2:3::a1", "fd00:1:2:3::a2", "10.0.0.9", "10.0.0.10"]) {
        h.from.peer = peer;
        held.push(h.app.request("/keyholder/v1/chains", { headers: signed(keyC, { holder: A }).headers }));
        await tick();
      }
      expect((await held[1])?.status).toBe(503);
      expect((await held[3])?.status).toBe(503);
      h.from.peer = "10.0.0.7";
      const ownA = h.app.request("/keyholder/v1/chains", { headers: signed(keyA, { holder: A }).headers });
      await tick();
      h.from.peer = "10.0.0.8";
      const ownB = h.app.request("/keyholder/v1/chains", { headers: signed(keyB, { holder: B }).headers });
      await tick();
      open();
      expect([(await ownA).status, (await ownB).status]).toEqual([200, 200]);
      expect([(await held[0])?.status, (await held[2])?.status]).toEqual([401, 401]);
      expect(h.presence.busyCount(A, h.clock.now).window).toBe(0);
    });

    it("a signed message from another address meets the holder's place only after its signature, and counts", async () => {
      const h = harness();
      h.presence.contact(A, "10.0.0.7", h.clock.now);
      // As an outcome of the holder keeps its place for its own body (4g-3).
      const kept = h.gate.budget.acquire(A);
      h.from.peer = "10.0.0.9";
      expect((await h.app.request("/keyholder/v1/chains", { headers: signed(keyB, { holder: A }).headers })).status).toBe(401);
      expect(h.presence.busyCount(A, h.clock.now).window).toBe(0);
      expect((await h.app.request("/keyholder/v1/chains", { headers: signed(keyA, { holder: A }).headers })).status).toBe(503);
      expect(h.presence.busyCount(A, h.clock.now).window).toBe(1);
      kept?.();
    });

    it("a stranger without a place of its own is refused busy and counted for no holder; from the holder's address it is", async () => {
      let open = (): void => undefined;
      const h = harness(new Promise((resolve) => (open = resolve)));
      h.from.peer = "10.0.0.9";
      const held = h.app.request("/keyholder/v1/chains", { headers: signed(keyB, { holder: A }).headers });
      await tick();
      const refused = await h.app.request("/keyholder/v1/chains", { headers: signed(keyB, { holder: A }).headers });
      expect(refused.status).toBe(503);
      expect(await refused.json()).toEqual({ error: "keyholder-busy" });
      expect(h.presence.busyCount(A, h.clock.now).window).toBe(0);
      open();
      expect((await held).status).toBe(401);

      // The holder last authenticated from 10.0.0.7; a second request of its own address meets the first one's check.
      let again = (): void => undefined;
      const k = harness(new Promise((resolve) => (again = resolve)));
      k.presence.contact(A, "10.0.0.7", k.clock.now);
      const first = k.app.request("/keyholder/v1/chains", { headers: signed(keyA, { holder: A }).headers });
      await tick();
      expect((await k.app.request("/keyholder/v1/chains", { headers: signed(keyA, { holder: A }).headers })).status).toBe(503);
      expect(k.presence.busyCount(A, k.clock.now).window).toBe(1);
      again();
      expect((await first).status).toBe(200);
    });

    it("counts an IPv4 address mapped into IPv6 as the address itself, for the place and for the holder's address", async () => {
      let open = (): void => undefined;
      const h = harness(new Promise((resolve) => (open = resolve)));
      h.presence.contact(A, "10.0.0.7", h.clock.now);
      const first = h.app.request("/keyholder/v1/chains", { headers: signed(keyA, { holder: A }).headers });
      await tick();
      h.from.peer = "::ffff:10.0.0.7";
      expect((await h.app.request("/keyholder/v1/chains", { headers: signed(keyA, { holder: A }).headers })).status).toBe(503);
      expect(h.presence.busyCount(A, h.clock.now).window).toBe(1);
      open();
      expect((await first).status).toBe(200);
    });

    it("takes the nonce once when the same signed message is checked from two addresses at once", async () => {
      let open = (): void => undefined;
      const h = harness(new Promise((resolve) => (open = resolve)));
      const message = signed(keyA, { holder: A });
      const first = h.app.request("/keyholder/v1/chains", { headers: message.headers });
      await tick();
      h.from.peer = "10.0.0.9";
      const copy = h.app.request("/keyholder/v1/chains", { headers: message.headers });
      await tick();
      open();
      expect([(await first).status, (await copy).status].sort()).toEqual([200, 401]);
    });
  });

  it("records the hello of an authenticated holder: last contact, peer, machine, process and state_id", async () => {
    const h = harness();
    const hello = signed(keyA, { holder: A, method: "POST", path: "/keyholder/v1/hello", body_sha256: sha256Hex(Buffer.from(HELLO)) });
    expect((await h.app.request("/keyholder/v1/hello", { method: "POST", headers: hello.headers, body: HELLO })).status).toBe(204);
    expect(h.presence.list()).toEqual([{ holder: A, last_contact: NOW.toISOString(), peer: "10.0.0.7", machine: "machine-holder-1", process: "a".repeat(32), state_id: "b".repeat(32), verify: "on", integrity: "off", release: "off" }]);
    const bad = JSON.stringify({ machine: "m", process: "x", state_id: "b".repeat(32), verify: "on", integrity: "off" });
    const refused = signed(keyA, { holder: A, method: "POST", path: "/keyholder/v1/hello", body_sha256: sha256Hex(Buffer.from(bad)) });
    expect((await h.app.request("/keyholder/v1/hello", { method: "POST", headers: refused.headers, body: bad })).status).toBe(400);
  });

  it("refuses a hello of the other form: integrity and release are required and on or off only (4f-1e-2b-2 point 4, 4i-6c k3)", async () => {
    const h = harness();
    const base = { machine: "machine-holder-1", process: "a".repeat(32), state_id: "b".repeat(32), verify: "on", ...EMPTY_HEAD };
    const forms = [
      JSON.stringify({ ...base, release: "off" }),
      JSON.stringify({ ...base, integrity: "unknown", release: "off" }),
      JSON.stringify({ ...base, integrity: "off" }),
      JSON.stringify({ ...base, integrity: "off", release: "unknown" }),
    ];
    for (const body of forms) {
      const request = signed(keyA, { holder: A, method: "POST", path: "/keyholder/v1/hello", body_sha256: sha256Hex(Buffer.from(body)) });
      expect((await h.app.request("/keyholder/v1/hello", { method: "POST", headers: request.headers, body })).status, body).toBe(400);
    }
    expect(h.presence.list().map((seen) => [seen.integrity, seen.release])).toEqual([[null, null]]);
  });

  describe("the journal head in hello and poll (16.18 4i-4a)", () => {
    const X = "1".repeat(64);
    const Y = "2".repeat(64);
    const head = (state: string, lines: number, sha256: string, prev = "0".repeat(64)) => ({ state_id: state.repeat(32), journal_lines: lines, journal_sha256: sha256, journal_prev: prev });
    async function hello(h: ReturnType<typeof harness>, fields: Record<string, unknown>): Promise<number> {
      const body = JSON.stringify({ machine: "machine-holder-1", process: "a".repeat(32), verify: "on", integrity: "off", release: "off", ...fields });
      const request = signed(keyA, { holder: A, method: "POST", path: "/keyholder/v1/hello", body_sha256: sha256Hex(Buffer.from(body)) });
      return (await h.app.request("/keyholder/v1/hello", { method: "POST", headers: request.headers, body })).status;
    }
    async function poll(h: ReturnType<typeof harness>, query: string): Promise<{ status: number; text: string }> {
      const path = `/keyholder/v1/requests?${query}`;
      const answer = await h.app.request(path, { headers: signed(keyA, { holder: A, path }).headers });
      return { status: answer.status, text: await answer.text() };
    }
    const query = (fields: ReturnType<typeof head>): string => new URLSearchParams({ ...fields, journal_lines: String(fields.journal_lines) }).toString();
    const alarms = (h: ReturnType<typeof harness>, event: string) => h.logs.filter((line) => (JSON.parse(line) as { event: string }).event === event);

    it("is required in both (c2): a hello or a poll without it, or with a count of another spelling, is refused", async () => {
      const h = harness();
      expect(await hello(h, { state_id: "b".repeat(32) })).toBe(400);
      expect(await hello(h, { ...head("b", 1, X), journal_prev: undefined })).toBe(400);
      expect((await poll(h, "wait=0")).status).toBe(400);
      expect((await poll(h, query(head("b", 1, X)).replace("journal_lines=1", "journal_lines=01"))).status).toBe(400);
      expect((await poll(h, `${query(head("b", 1, X))}&journal_extra=1`)).status).toBe(400);
      expect(h.journalDb.prepare("SELECT count(*) AS n FROM sealed_holder_journal").get()).toEqual({ n: 0 });
      expect(await hello(h, head("b", 1, X))).toBe(204);
      expect((await poll(h, query(head("b", 1, X)))).status).toBe(204);
    });

    it("a hello that steps back is taken and raises the alarm; the poll answers 409 until a new state_id (d5)", async () => {
      const h = harness();
      expect(await hello(h, head("b", 3, X))).toBe(204);
      expect(await hello(h, head("b", 2, Y))).toBe(204);
      expect(h.presence.list()[0]?.state_id).toBe("b".repeat(32));
      expect(alarms(h, "sealed-holder-journal-behind")).toHaveLength(1);
      // Even the head the host stored is refused now under this state_id: the mark stays.
      expect(await poll(h, query(head("b", 3, X)))).toEqual({ status: 409, text: JSON.stringify({ error: "sealed-holder-journal-behind" }) });
      expect((await poll(h, query(head("b", 9, Y)))).status).toBe(409);
      expect(alarms(h, "sealed-holder-journal-behind")).toHaveLength(1);
      expect((await poll(h, query(head("c", 0, "0".repeat(64))))).status).toBe(204);
      expect(alarms(h, "sealed-holder-state-changed")).toHaveLength(1);
    });

    it("a poll that steps back answers 409 and hands nothing; one further on moves the stored head", async () => {
      const h = harness();
      expect((await poll(h, query(head("b", 2, X)))).status).toBe(204);
      expect((await poll(h, query(head("b", 3, Y, X)))).status).toBe(204);
      expect(h.journalDb.prepare("SELECT channel_lines AS lines, channel_sha256 AS sha256 FROM sealed_holder_journal").all()).toEqual([{ lines: 3, sha256: Y }]);
      expect((await poll(h, query(head("b", 3, X, X)))).status).toBe(409);
    });
  });

  it("binds only a literal private address", () => {
    for (const host of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.254", "192.168.1.1", "100.64.0.1", "100.127.255.254", "::1", "fd12:3456::1", "fc00::1"]) {
      expect(privateListenAddress(host), host).toBe(true);
    }
    for (const host of ["0.0.0.0", "8.8.8.8", "172.32.0.1", "100.128.0.1", "192.169.0.1", "::", "2001:db8::1", "fe80::1", "localhost", "example.invalid"]) {
      expect(privateListenAddress(host), host).toBe(false);
    }
  });
});

describe("doctor signals of the channel (16.14 4d-1)", () => {
  const seen = (fields: Partial<HolderPresence>): HolderPresence => ({ holder: A, last_contact: NOW.toISOString(), peer: "10.0.0.7", machine: "machine-holder-1", process: null, state_id: null, verify: null, integrity: null, release: null, ...fields });
  const host = { addresses: ["10.0.0.2", "fd00::2"], machine: "machine-host-1" };

  it("names the signal that host and holder share a machine, and none otherwise", () => {
    expect(sameMachineSignal(seen({ peer: "127.0.0.1" }), host)).toBe("peer-loopback");
    expect(sameMachineSignal(seen({ peer: "::ffff:127.0.0.1" }), host)).toBe("peer-loopback");
    expect(sameMachineSignal(seen({ peer: "::1" }), host)).toBe("peer-loopback");
    expect(sameMachineSignal(seen({ peer: "10.0.0.2" }), host)).toBe("peer-own-address");
    expect(sameMachineSignal(seen({ machine: "machine-host-1" }), host)).toBe("machine-id");
    expect(sameMachineSignal(seen({}), host)).toBeNull();
    expect(sameMachineSignal(seen({ peer: null, machine: null }), { addresses: [], machine: null })).toBeNull();
  });

  const at = (minutes: number): Date => new Date(NOW.getTime() + minutes * 60_000);
  const hello = (process: string) => ({ machine: "machine-holder-1", process: process.repeat(32), state_id: "b".repeat(32), verify: "on" as const, integrity: "off" as const, release: "off" as const, ...EMPTY_HEAD });

  it("alternating process values of one holder within 15 minutes are a duplicate", () => {
    const presence = new ChannelPresence();
    presence.hello(A, hello("1"), null, at(0));
    presence.hello(A, hello("2"), null, at(1));
    expect(presence.duplicate(A, at(1))).toBe(false);
    presence.hello(A, hello("1"), null, at(2));
    expect(presence.duplicate(A, at(2))).toBe(true);
  });

  it("a restart brings a new value and never the old one back, so it is no duplicate", () => {
    const presence = new ChannelPresence();
    presence.hello(A, hello("1"), null, at(0));
    presence.hello(A, hello("1"), null, at(5));
    presence.hello(A, hello("2"), null, at(6));
    presence.hello(A, hello("2"), null, at(11));
    expect(presence.duplicate(A, at(11))).toBe(false);
    presence.hello(B, hello("1"), null, at(0));
    presence.hello(B, hello("2"), null, at(20));
    presence.hello(B, hello("3"), null, at(40));
    expect(presence.duplicate(B, at(40))).toBe(false);
  });

  it("counts the busy refusals of a holder by kind in hourly buckets over 24 hours, apart from every other holder (#417)", () => {
    const presence = new ChannelPresence();
    presence.busy(A, at(0), "window");
    presence.busy(A, at(60), "window");
    presence.busy(A, at(61), "second-poll");
    expect(presence.busyCount(A, at(61))).toEqual({ window: 2, reseal: 0, second_poll: 1 });
    expect(presence.busyCount(B, at(61))).toEqual({ window: 0, reseal: 0, second_poll: 0 });
    // The bucket of the first hour expires 24 hours after it began, the second one an hour later.
    expect(presence.busyCount(A, at(24 * 60 - 1))).toEqual({ window: 2, reseal: 0, second_poll: 1 });
    expect(presence.busyCount(A, at(24 * 60))).toEqual({ window: 1, reseal: 0, second_poll: 1 });
    expect(presence.busyCount(A, at(25 * 60))).toEqual({ window: 0, reseal: 0, second_poll: 0 });
  });

  it("moves an hour's window refusals to the re-seal when the holder sent a re-seal request in that hour (#417)", () => {
    const presence = new ChannelPresence();
    presence.busy(A, at(0), "window");
    presence.busy(A, at(70), "window");
    presence.busy(A, at(75), "second-poll");
    presence.resealing(A, at(119));
    expect(presence.busyCount(A, at(120))).toEqual({ window: 1, reseal: 1, second_poll: 1 });
    expect(presence.busyCount(B, at(120))).toEqual({ window: 0, reseal: 0, second_poll: 0 });
  });

  it("keeps at most 24 buckets per holder however long it is refused (#417, R4)", () => {
    const presence = new ChannelPresence();
    for (let hour = 0; hour < 24 * 30; hour += 1) {
      for (let i = 0; i < 10; i += 1) presence.busy(A, at(hour * 60 + i), "window");
    }
    expect(presence.busyCount(A, at(24 * 30 * 60 - 1))).toEqual({ window: 240, reseal: 0, second_poll: 0 });
    expect(presence.busyBuckets()).toBe(24);
  });
});

describe("GET /keyholder/v1/integrity (16.16, 4f-1c)", () => {
  const PATH = "/keyholder/v1/integrity";
  const REPORT = { v: 1, at: "2026-11-12T09:50:00Z", values: REPORT_VALUES } satisfies IntegrityReport;
  const STORED: StoredManifest = { seq: 4, statement: "{\"seq\":4}", statement_sha256: "c".repeat(64), submitted_at: "2026-11-12T09:00:00.000Z", signatures: [{ scope: "acme", signature: "sig-acme" }] };

  it("serves a named holder the report of this request and the newest manifest", async () => {
    const h = harness();
    h.integrity.read = { ok: true, report: REPORT };
    h.integrity.manifest = STORED;
    const answer = await h.app.request(PATH, { headers: signed(keyA, { holder: A, path: PATH }).headers });
    expect([answer.status, await answer.json()]).toEqual([200, { instance: "inst-a", report: REPORT, manifest: { statement: STORED.statement, signatures: STORED.signatures } }]);
    h.integrity.manifest = null;
    const none = await h.app.request(PATH, { headers: signed(keyA, { holder: A, path: PATH }).headers });
    expect(await none.json()).toMatchObject({ manifest: null });
  });

  it("answers 503 sealed-manifest-report-missing with each reason", async () => {
    for (const reason of ["absent", "stale", "unreadable", "writable"] as const) {
      const h = harness();
      h.integrity.read = { ok: false, code: "sealed-manifest-report-missing", reason };
      const answer = await h.app.request(PATH, { headers: signed(keyB, { holder: B, path: PATH }).headers });
      expect([answer.status, await answer.json()]).toEqual([503, { error: "sealed-manifest-report-missing", reason }]);
    }
  });

  it("gives a holder no stored epoch names report and manifest null, without reading either", async () => {
    const h = harness();
    h.integrity.read = { ok: true, report: REPORT };
    h.integrity.manifest = STORED;
    const answer = await h.app.request(PATH, { headers: signed(keyC, { holder: C, path: PATH }).headers });
    expect([answer.status, await answer.json()]).toEqual([200, { instance: "inst-a", report: null, manifest: null }]);
    expect(h.integrity.reads).toBe(0);
  });

  it("refuses 401 keyholder-auth before anything is read, and a query with 400 validation-failed", async () => {
    const h = harness();
    const forged = await h.app.request(PATH, { headers: signed(keyB, { holder: A, path: PATH }).headers });
    expect([forged.status, await forged.json()]).toEqual([401, { error: "keyholder-auth" }]);
    expect((await h.app.request(PATH)).status).toBe(401);
    expect(h.integrity.reads).toBe(0);
    const query = `${PATH}?since=2026-11-01T00:00:00.000Z`;
    const withQuery = await h.app.request(query, { headers: signed(keyA, { holder: A, path: query }).headers });
    expect([withQuery.status, await withQuery.json()]).toEqual([400, { error: "validation-failed" }]);
    expect(h.integrity.reads).toBe(0);
  });

  it("spawns only for the channel signature, and the ops routes are not on the channel", async () => {
    const h = harness();
    h.integrity.read = { ok: true, report: REPORT };
    expect((await h.app.request(PATH, { headers: signed(keyA, { holder: A, path: PATH }).headers })).status).toBe(200);
    expect(h.spawns).toEqual([[keyA.publicKey]]);
    for (const path of ["/ops/sealed/manifest", "/ops/sealed/manifest/draft"]) {
      const answer = await h.app.request(path, { headers: signed(keyA, { holder: A, path }).headers });
      expect([path, answer.status === 200, ((await answer.json()) as { error?: string }).error]).toEqual([path, false, expect.stringMatching(/^(keyholder-auth|not-found)$/) as unknown]);
    }
  });
});
