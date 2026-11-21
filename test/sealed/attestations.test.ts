import { randomBytes } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { SealedConfig } from "../../src/config/sealed.js";
import type { Db } from "../../src/db/connection.js";
import { ScopeLockedError } from "../../src/db/scope-store.js";
import { createKeyholderChannelApp, openKeyholderChannel } from "../../src/http/keyholder-channel.js";
import { encryptToRecipients } from "../../src/keys/age.js";
import { jsonLogger } from "../../src/log.js";
import { nextVerifyTask, submitAttestation, verificationReport, type AttestContext } from "../../src/sealed/attestations.js";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import { submitEpoch, submitPinConfirm } from "../../src/sealed/chain-store.js";
import {
  AttestationAnswer,
  CHANNEL_MESSAGE_HEADER,
  CHANNEL_SIGNATURE_HEADER,
  ChannelPresence,
  NonceWindow,
  sha256Hex,
  SpawnBudget, StrangerChecks,
  VERIFY_REF_HEADER,
  VerifyTask,
  type ChannelGate,
} from "../../src/sealed/channel.js";
import { sealedMeta } from "../../src/sealed/meta.js";
import { SEALED_CHANNEL_NAMESPACE, verifySshSignature } from "../../src/sealed/ssh-signature.js";
import { commitSeal, prepareSeal, type SealContext, type SealInput } from "../../src/sealed/store.js";
import { graphFixture, seedEntity, type GraphFixture } from "../graph/support.js";
import { devApp, devEnv } from "../http/fixture.js";
import { holderId, KEYGEN, recipientEntry, signStatement, sshKey, sshSign, tagRecipient, type SshTestKey } from "../helpers/sealed-keys.js";
import { closeStores } from "../support/db.js";
import { CHAIN_CTX, chainKeys, pinEpoch, standardSet, strictSet, type ChainKeys } from "../support/sealed-chain.js";
import { ageBlob, seedResealed } from "../support/sealed.js";
import { CallerStore } from "../../src/sealed/caller-store.js";
import { testJournals } from "../support/journals.js";

// Verification on the host (architecture.md §16.14 4e-1). Invented holders, keys and values only (AGENTS.md); X25519
// and ed25519/ECDSA test keys, never a Secure Enclave key.

const ATTEST = "groundnote-sealed-attest";
const NOW = new Date("2026-11-11T10:00:00.000Z");
const AT = "2026-11-11T09:59:00.000Z";
const CONFIG = SealedConfig.parse({
  scopes: { acme: { tier: "standard" } },
  kinds: { "tax-id": { form: "value", min_tier: "strict" }, "id-card-no": { form: "value", valid_until: true } },
});
const SEAL: SealContext = { scope: "acme", scopeTier: "standard", config: CONFIG };

let keys: ChainKeys;
let alwaysOnKey: SshTestKey;
let authKey: SshTestKey;
let alwaysOn: string;

beforeAll(async () => {
  const base = await chainKeys();
  alwaysOnKey = sshKey("ed25519");
  authKey = sshKey("ed25519");
  keys = { ...base, alwaysOn: recipientEntry("always-on", tagRecipient(), alwaysOnKey.publicKey) };
  alwaysOn = keys.alwaysOn.holder;
});

const fixtures: GraphFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) closeStores(f.stores);
});

interface Blob {
  sid: string;
  entryId: string;
  sha256: string;
}

async function seal(db: Db, person: string, kind: string, at: Date, context: SealContext = SEAL): Promise<Blob> {
  const input: SealInput = { kind, subject: { type: "entity", ref: `entity/${person}` }, content: { form: "value", value: "ERFUNDEN-0042" }, origin: "person", createdBy: "person:7", ...(kind === "id-card-no" ? { validUntil: "2030-01-31" } : {}) };
  const prepared = await prepareSeal(db, context, input, { encrypt: encryptToRecipients });
  if (!prepared.ok) throw new Error(prepared.code);
  const committed = db.transaction(() => commitSeal(db, context, prepared.prepared, at))();
  if (!committed.ok) throw new Error(committed.code);
  const row = db.prepare("SELECT blob_sha256 FROM sealed_blob WHERE entry_id = ?").get(committed.sealed.entryId) as { blob_sha256: string };
  return { sid: committed.sealed.sid, entryId: committed.sealed.entryId, sha256: row.blob_sha256 };
}

async function scope(): Promise<{ db: Db; standard: Blob; later: Blob; strict: Blob }> {
  const f = graphFixture();
  fixtures.push(f);
  await pinEpoch(f.db, keys, strictSet(keys, 1, { "tax-id": "strict" }));
  await pinEpoch(f.db, keys, standardSet(keys, 1, 1));
  const person = seedEntity(f.db, { name: "Erika Beispiel", type: "person", status: "active" });
  const standard = await seal(f.db, person, "id-card-no", new Date("2026-11-10T08:00:00.000Z"));
  const later = await seal(f.db, person, "id-card-no", new Date("2026-11-10T09:00:00.000Z"));
  const strict = await seal(f.db, person, "tax-id", new Date("2026-11-10T07:00:00.000Z"));
  return { db: f.db, standard, later, strict };
}

function ctx(db: Db, spawns: string[][] = []): AttestContext {
  return {
    instance: "inst-a",
    keygen: KEYGEN,
    verify: (input) => {
      spawns.push([...input.signers]);
      return verifySshSignature(input);
    },
    scopeDb: (name) => (name === "acme" ? db : undefined),
  };
}

function attestation(blob: Blob, change: Record<string, unknown> = {}): Record<string, unknown> {
  return { v: 1, instance: "inst-a", scope: "acme", sid: blob.sid, n: 1, blob_sha256: blob.sha256, holder: alwaysOn, verify_kind: "full", ok: true, at: AT, ...change };
}

const checks = (db: Db): number => (db.prepare("SELECT count(*) AS n FROM sealed_blob_check").get() as { n: number }).n;

describe("submitAttestation (16.14 4e-1)", () => {
  it("stores a valid attestation once and moves verified from none to full", async () => {
    const s = await scope();
    expect(sealedMeta(s.db, "acme", s.standard.entryId, 1)?.verified).toBe("none");
    const signed = signStatement(alwaysOnKey, ATTEST, attestation(s.standard));
    const spawns: string[][] = [];
    expect(await submitAttestation(ctx(s.db, spawns), alwaysOn, signed, NOW)).toEqual({ ok: true, answer: { scope: "acme", sid: s.standard.sid, n: 1, verify_kind: "full", ok: true, stored: true } });
    expect(spawns).toEqual([[alwaysOnKey.publicKey]]);
    expect(sealedMeta(s.db, "acme", s.standard.entryId, 1)?.verified).toBe("full");
    expect(await submitAttestation(ctx(s.db, spawns), alwaysOn, signed, NOW)).toMatchObject({ ok: true, answer: { stored: false } });
    expect(spawns).toHaveLength(1);
    const other = signStatement(alwaysOnKey, ATTEST, attestation(s.standard, { at: "2026-11-11T09:59:30.000Z" }));
    expect(await submitAttestation(ctx(s.db), alwaysOn, other, NOW)).toEqual({ ok: false, code: "sealed-attest-exists" });
    expect(checks(s.db)).toBe(1);
  });

  it("refuses one signed with the auth_key: only the signing_key of the signed chain counts", async () => {
    const s = await scope();
    const spawns: string[][] = [];
    const result = await submitAttestation(ctx(s.db, spawns), alwaysOn, signStatement(authKey, ATTEST, attestation(s.standard)), NOW);
    expect(result).toEqual({ ok: false, code: "sealed-not-a-signer" });
    expect(spawns).toEqual([[alwaysOnKey.publicKey]]);
    expect(checks(s.db)).toBe(0);
  });

  it("refuses one naming another holder, another blob_sha256 or a blob outside the holder's chains, without a spawn", async () => {
    const s = await scope();
    const spawns: string[][] = [];
    const cases: [Record<string, unknown>, Blob, string, string][] = [
      [{ holder: keys.interactive.holder }, s.standard, alwaysOn, "sealed-attest-holder"],
      [{ blob_sha256: "f".repeat(64) }, s.standard, alwaysOn, "sealed-blob-mismatch"],
      [{}, s.strict, alwaysOn, "sealed-attest-unknown"],
      [{ sid: "s9999" }, s.standard, alwaysOn, "sealed-attest-unknown"],
      [{ scope: "beta" }, s.standard, alwaysOn, "sealed-attest-unknown"],
      [{ instance: "inst-b" }, s.standard, alwaysOn, "sealed-wrong-instance"],
      [{ at: "2026-11-11T10:06:00.000Z" }, s.standard, alwaysOn, "sealed-statement-future"],
    ];
    for (const [change, blob, holder, code] of cases) {
      const result = await submitAttestation(ctx(s.db, spawns), holder, signStatement(alwaysOnKey, ATTEST, attestation(blob, change)), NOW);
      expect(result, code).toEqual({ ok: false, code });
    }
    // The holder the channel authenticated is `alwaysOn`; a statement of the interactive holder signed by its own key stays refused.
    const foreign = signStatement(keys.interactiveKey, ATTEST, attestation(s.standard, { holder: keys.interactive.holder }));
    expect(await submitAttestation(ctx(s.db, spawns), alwaysOn, foreign, NOW)).toEqual({ ok: false, code: "sealed-attest-holder" });
    expect(spawns).toEqual([]);
    expect(checks(s.db)).toBe(0);
  });

  it("checks the holder before any scope is resolved and looks up standard blobs only (S4, S5)", async () => {
    const s = await scope();
    const asked: string[] = [];
    const spawns: string[][] = [];
    const counting: AttestContext = {
      ...ctx(s.db, spawns),
      scopeDb: (name) => {
        asked.push(name);
        return name === "acme" ? s.db : undefined;
      },
    };
    const foreignHolder = signStatement(alwaysOnKey, ATTEST, attestation(s.standard, { holder: keys.interactive.holder, scope: "gamma" }));
    expect(await submitAttestation(counting, alwaysOn, foreignHolder, NOW)).toEqual({ ok: false, code: "sealed-attest-holder" });
    expect(asked).toEqual([]);
    // The interactive holder is named by the strict chain, but a strict blob is no candidate before PR 6.
    const strictOwn = signStatement(keys.interactiveKey, ATTEST, attestation(s.strict, { holder: keys.interactive.holder }));
    expect(await submitAttestation(counting, keys.interactive.holder, strictOwn, NOW)).toEqual({ ok: false, code: "sealed-attest-unknown" });
    expect(spawns).toEqual([]);
    expect(checks(s.db)).toBe(0);
  });

  it("stores a failed verification, which leaves verified at none and is reported", async () => {
    const s = await scope();
    const result = await submitAttestation(ctx(s.db), alwaysOn, signStatement(alwaysOnKey, ATTEST, attestation(s.standard, { ok: false })), NOW);
    expect(result).toMatchObject({ ok: true, answer: { ok: false, stored: true } });
    expect(sealedMeta(s.db, "acme", s.standard.entryId, 1)?.verified).toBe("none");
    expect(verificationReport(s.db, "acme").failed).toEqual([{ ref: `groundnote:sealed/acme/${s.standard.sid}@1`, holder: alwaysOn, verify_kind: "full", checked_at: NOW.toISOString() }]);
  });
});

describe("nextVerifyTask and verificationReport (16.14 4e-1)", () => {
  it("serves the stored maps verbatim from generation 1 to the served blob, none for generation 1 (16.19 4j-2)", async () => {
    const s = await scope();
    expect(nextVerifyTask(s.db, "acme", alwaysOn)?.task.maps).toEqual([]);
    const second = ageBlob("erfunden neu versiegelt");
    const third = ageBlob("erfunden zweimal neu versiegelt");
    seedResealed(s.db, s.standard.entryId, 1, second);
    seedResealed(s.db, s.standard.entryId, 1, third);
    const task = nextVerifyTask(s.db, "acme", alwaysOn)?.task;
    expect(task?.blob_sha256).toBe(sha256Hex(third));
    const stored = (sha: string): unknown => s.db.prepare("SELECT statement, signature FROM sealed_reseal_map WHERE new_sha256 = ?").get(sha);
    expect(task?.maps).toEqual([stored(sha256Hex(second)), stored(sha256Hex(third))]);
    expect(task?.maps.map((map) => (JSON.parse(map.statement) as { old_sha256: string }).old_sha256)).toEqual([s.standard.sha256, sha256Hex(second)]);
  });

  it("answers the oldest blob of the holder's chains with the fields of P6, never one it attested", async () => {
    const s = await scope();
    const first = nextVerifyTask(s.db, "acme", alwaysOn);
    expect(VerifyTask.parse(first?.task)).toMatchObject({
      scope: "acme", sid: s.standard.sid, n: 1, tier: "standard", epoch: 1, blob_sha256: s.standard.sha256,
      fields: { v: 1, scope: "acme", sid: s.standard.sid, version: 1, kind: "id-card-no", form: "value", media_type: null, valid_until: "2030-01-31", document_date: null, size_bucket: 256 },
    });
    expect(first?.task.fields.subject).toMatchObject({ type: "entity" });
    expect(VerifyTask.safeParse({ ...first?.task, fields: { ...first?.task.fields, media_type: "Text/HTML; x" } }).success).toBe(false);
    const stored = s.db.prepare("SELECT blob FROM sealed_blob WHERE entry_id = ?").get(s.standard.entryId) as { blob: Buffer };
    expect(Buffer.from(first?.task.blob ?? "", "base64").equals(stored.blob)).toBe(true);
    await submitAttestation(ctx(s.db), alwaysOn, signStatement(alwaysOnKey, ATTEST, attestation(s.standard, { ok: false })), NOW);
    expect(nextVerifyTask(s.db, "acme", alwaysOn)?.task.sid).toBe(s.later.sid);
    await submitAttestation(ctx(s.db), alwaysOn, signStatement(alwaysOnKey, ATTEST, attestation(s.later)), NOW);
    // The strict blob is older than both, but no strict chain names the always-on holder.
    expect(nextVerifyTask(s.db, "acme", alwaysOn)).toBeUndefined();
    expect(nextVerifyTask(s.db, "acme", holderId())).toBeUndefined();
    // The interactive holder is named by the strict chain too, but a strict blob is never a candidate before PR 6.
    expect(nextVerifyTask(s.db, "acme", keys.interactive.holder)?.task.sid).toBe(s.standard.sid);
    for (const blob of [s.standard, s.later]) {
      const own = attestation(blob, { holder: keys.interactive.holder });
      expect(await submitAttestation(ctx(s.db), keys.interactive.holder, signStatement(keys.interactiveKey, ATTEST, own), NOW)).toMatchObject({ ok: true });
    }
    expect(nextVerifyTask(s.db, "acme", keys.interactive.holder)).toBeUndefined();
  });

  it("lists unverified standard blobs oldest first and a blob only some holders can open (two invented holders)", async () => {
    const s = await scope();
    const ref = (blob: Blob): string => `groundnote:sealed/acme/${blob.sid}@1`;
    expect(verificationReport(s.db, "acme").unverified).toEqual([
      { ref: ref(s.standard), since: "2026-11-10T08:00:00.000Z" },
      { ref: ref(s.later), since: "2026-11-10T09:00:00.000Z" },
    ]);
    await submitAttestation(ctx(s.db), alwaysOn, signStatement(alwaysOnKey, ATTEST, attestation(s.standard)), NOW);
    expect(verificationReport(s.db, "acme").partly_readable).toEqual([]);
    const broken = attestation(s.standard, { holder: keys.interactive.holder, ok: false });
    expect(await submitAttestation(ctx(s.db), keys.interactive.holder, signStatement(keys.interactiveKey, ATTEST, broken), NOW)).toMatchObject({ ok: true });
    const report = verificationReport(s.db, "acme");
    expect(report.unverified.map((blob) => blob.ref)).toEqual([ref(s.later)]);
    expect(report.partly_readable).toEqual([{ ref: ref(s.standard), readable: [alwaysOn], unreadable: [keys.interactive.holder] }]);
    expect(report.failed.map((row) => row.ref)).toEqual([ref(s.standard)]);
    // Sealed again (a further generation): what was reported of the old one no longer counts, so the remedy turns doctor green.
    seedResealed(s.db, s.standard.entryId, 1, ageBlob("erfunden neu versiegelt"));
    const after = verificationReport(s.db, "acme");
    expect(after.failed).toEqual([]);
    expect(after.partly_readable).toEqual([]);
    expect(after.unverified.map((blob) => blob.ref)).toEqual([ref(s.standard), ref(s.later)]);
  });
});

describe("routes /keyholder/v1/verify and /keyholder/v1/attestations (16.14 4e-1)", () => {
  function app(db: Db, scopes: readonly string[] = ["acme"], scopeDb: (name: string) => Db | undefined = (name) => (name === "acme" ? db : undefined), budget: SpawnBudget = new SpawnBudget()) {
    const gate: ChannelGate = {
      instance: "inst-a",
      keygen: KEYGEN,
      holder: (id) => (id === alwaysOn ? { auth_key: authKey.publicKey, revoked: false } : undefined),
      nonces: new NonceWindow(),
      strangers: new StrangerChecks(),
      budget,
      verify: verifySshSignature,
      now: () => NOW,
      startedAt: new Date(NOW.getTime() - 60 * 60_000),
      chainKeys: () => new Set(),
    };
    return createKeyholderChannelApp({ gate, presence: new ChannelPresence(), scopes, epochs: () => [], scopeDb, peer: () => "10.0.0.7", callers: new CallerStore(30_000), journals: testJournals(), integrity: { report: () => ({ ok: false, code: "sealed-manifest-report-missing", reason: "absent" }), manifest: () => null }, log: jsonLogger(() => undefined) });
  }

  function headers(method: "GET" | "POST", path: string, body: Uint8Array = new Uint8Array()): Record<string, string> {
    const message = { v: 1, instance: "inst-a", holder: alwaysOn, method, path, body_sha256: sha256Hex(body), at: NOW.toISOString(), nonce: randomBytes(32).toString("hex") };
    const bytes = Buffer.from(canonicalJson(message), "utf8");
    return { [CHANNEL_MESSAGE_HEADER]: bytes.toString("base64"), [CHANNEL_SIGNATURE_HEADER]: Buffer.from(sshSign(authKey, SEALED_CHANNEL_NAMESPACE, bytes), "utf8").toString("base64") };
  }

  async function post(target: ReturnType<typeof app>, body: object): Promise<Response> {
    const bytes = Buffer.from(JSON.stringify(body), "utf8");
    return target.request("/keyholder/v1/attestations", { method: "POST", body: bytes, headers: headers("POST", "/keyholder/v1/attestations", bytes) });
  }

  it("serves the next blob, takes its attestation with 201, then answers 204", async () => {
    const s = await scope();
    const channel = app(s.db);
    const first = await channel.request("/keyholder/v1/verify", { headers: headers("GET", "/keyholder/v1/verify") });
    expect(first.status).toBe(200);
    expect(VerifyTask.parse(await first.json()).sid).toBe(s.standard.sid);
    for (const blob of [s.standard, s.later]) {
      const signed = signStatement(alwaysOnKey, ATTEST, attestation(blob));
      const answer = await post(channel, { statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature });
      expect(answer.status).toBe(201);
      expect(AttestationAnswer.parse(await answer.json())).toMatchObject({ sid: blob.sid, stored: true });
    }
    const signed = signStatement(alwaysOnKey, ATTEST, attestation(s.later));
    const again = await post(channel, { statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature });
    expect(again.status).toBe(200);
    const done = await channel.request("/keyholder/v1/verify", { headers: headers("GET", "/keyholder/v1/verify") });
    expect(done.status).toBe(204);
  });

  it("answers sealed-attest-invalid with the reason, the signature code as it is, and never serves a scope outside sealed.scopes", async () => {
    const s = await scope();
    const channel = app(s.db);
    const foreign = signStatement(alwaysOnKey, ATTEST, attestation(s.strict));
    const refused = await post(channel, { statement: Buffer.from(foreign.bytes).toString("utf8"), signature: foreign.signature });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "sealed-attest-invalid", reason: "sealed-attest-unknown" });
    const byAuth = signStatement(authKey, ATTEST, attestation(s.standard));
    const signature = await post(channel, { statement: Buffer.from(byAuth.bytes).toString("utf8"), signature: byAuth.signature });
    expect(signature.status).toBe(400);
    expect(await signature.json()).toEqual({ error: "sealed-not-a-signer" });
    const shape = await post(channel, { statement: "{}" });
    expect(shape.status).toBe(400);
    expect(await shape.json()).toEqual({ error: "validation-failed" });
    const off = app(s.db, []);
    expect((await off.request("/keyholder/v1/verify", { headers: headers("GET", "/keyholder/v1/verify") })).status).toBe(204);
    const offAttest = signStatement(alwaysOnKey, ATTEST, attestation(s.standard));
    const offAnswer = await post(off, { statement: Buffer.from(offAttest.bytes).toString("utf8"), signature: offAttest.signature });
    expect(await offAnswer.json()).toEqual({ error: "sealed-attest-invalid", reason: "sealed-attest-unknown" });
    expect(checks(s.db)).toBe(0);
  });

  it("answers a refused statement, a second attestation, a busy budget and a query each with its own code", async () => {
    const s = await scope();
    const valid = attestation(s.standard);
    const spaced = signStatement(alwaysOnKey, ATTEST, valid);
    const notCanonical = await post(app(s.db), { statement: JSON.stringify(valid, null, 1), signature: spaced.signature });
    expect(notCanonical.status).toBe(400);
    expect(await notCanonical.json()).toEqual({ error: "sealed-attest-invalid", reason: "sealed-statement-not-canonical" });
    const missing = { ...valid };
    delete missing.ok;
    const invalid = signStatement(alwaysOnKey, ATTEST, missing);
    const schema = await post(app(s.db), { statement: Buffer.from(invalid.bytes).toString("utf8"), signature: invalid.signature });
    expect(await schema.json()).toEqual({ error: "sealed-attest-invalid", reason: "sealed-statement-invalid" });
    const channel = app(s.db);
    const first = signStatement(alwaysOnKey, ATTEST, valid);
    expect((await post(channel, { statement: Buffer.from(first.bytes).toString("utf8"), signature: first.signature })).status).toBe(201);
    const second = signStatement(alwaysOnKey, ATTEST, { ...valid, at: "2026-11-11T09:59:30.000Z" });
    const exists = await post(channel, { statement: Buffer.from(second.bytes).toString("utf8"), signature: second.signature });
    expect(exists.status).toBe(409);
    expect(await exists.json()).toEqual({ error: "sealed-attest-exists" });
    // The channel's own check takes the holder's place first; this budget then has none left for the attestation.
    class OncePerHolder extends SpawnBudget {
      private calls = 0;
      override acquire(holder: string): (() => void) | null {
        this.calls += 1;
        return this.calls === 1 ? super.acquire(holder) : null;
      }
    }
    const busy = await post(app(s.db, ["acme"], (name) => (name === "acme" ? s.db : undefined), new OncePerHolder()), { statement: Buffer.from(second.bytes).toString("utf8"), signature: second.signature });
    expect(busy.status).toBe(503);
    expect(await busy.json()).toEqual({ error: "keyholder-busy" });
    const query = await channel.request("/keyholder/v1/verify?scope=acme", { headers: headers("GET", "/keyholder/v1/verify?scope=acme") });
    expect(query.status).toBe(400);
    expect(await query.json()).toEqual({ error: "validation-failed" });
  });

  it("passes over the refs of skip, ignores a well-formed foreign or unknown ref and refuses every other query form (16.14 4e-2)", async () => {
    const s = await scope();
    const channel = app(s.db);
    const get = async (path: string): Promise<Response> => channel.request(path, { headers: headers("GET", path) });
    const plain = await (await get("/keyholder/v1/verify")).text();
    expect(VerifyTask.parse(JSON.parse(plain)).sid).toBe(s.standard.sid);
    expect(VerifyTask.parse(await (await get(`/keyholder/v1/verify?skip=acme/${s.standard.sid}@1`)).json()).sid).toBe(s.later.sid);
    expect((await get(`/keyholder/v1/verify?skip=acme/${s.standard.sid}@1,acme/${s.later.sid}@1`)).status).toBe(204);
    // Another version of a skipped sid is not skipped, and a ref of a foreign or unknown scope or version changes nothing.
    const ignored = await get(`/keyholder/v1/verify?skip=acme/${s.standard.sid}@2,beta/${s.standard.sid}@1,invented-scope/s0001@1,acme/s999999999999@999999999`);
    expect(ignored.status).toBe(200);
    expect(await ignored.text()).toBe(plain);
    const sixteen = Array.from({ length: 16 }, (_, i) => `acme/s${String(9000 + i)}@1`).join(",");
    expect((await get(`/keyholder/v1/verify?skip=${sixteen}`)).status).toBe(200);
    const refused = [
      "/keyholder/v1/verify?skip=",
      `/keyholder/v1/verify?skip=${sixteen},acme/s9999@1`,
      `/keyholder/v1/verify?skip=acme/${s.standard.sid}@1&skip=acme/${s.later.sid}@1`,
      `/keyholder/v1/verify?skip=acme/${s.standard.sid}@1&scope=acme`,
      "/keyholder/v1/verify?skip=acme/s001@1",
      "/keyholder/v1/verify?skip=acme/s0000000000001@1",
      "/keyholder/v1/verify?skip=acme/s0001@1234567890",
      "/keyholder/v1/verify?skip=acme/s0001@01",
      "/keyholder/v1/verify?skip=acme/s0001@0",
      "/keyholder/v1/verify?skip=Acme/s0001@1",
      "/keyholder/v1/verify?skip=acme/s0001@1,",
      "/keyholder/v1/verify?skip=groundnote:sealed/acme/s0001@1",
    ];
    for (const path of refused) {
      const answer = await get(path);
      expect([path, answer.status]).toEqual([path, 400]);
      expect(await answer.json()).toEqual({ error: "validation-failed" });
    }
  });

  it("names each task in x-groundnote-verify-ref before its body; the oldest blob named in skip hides no blob behind it (5g)", async () => {
    const s = await scope();
    const channel = app(s.db);
    const get = async (path: string): Promise<Response> => channel.request(path, { headers: headers("GET", path) });
    const head = await get("/keyholder/v1/verify");
    expect(head.headers.get(VERIFY_REF_HEADER)).toBe(`acme/${s.standard.sid}@1`);
    // The holder could not read the oldest: named in skip, the same LIMIT 1 query serves the next one, every round alike.
    for (let round = 0; round < 2; round += 1) {
      const next = await get(`/keyholder/v1/verify?skip=${head.headers.get(VERIFY_REF_HEADER) ?? ""}`);
      expect(next.headers.get(VERIFY_REF_HEADER)).toBe(`acme/${s.later.sid}@1`);
      expect(VerifyTask.parse(await next.json()).sid).toBe(s.later.sid);
    }
    expect((await get(`/keyholder/v1/verify?skip=acme/${s.standard.sid}@1,acme/${s.later.sid}@1`)).headers.get(VERIFY_REF_HEADER)).toBeNull();
  });

  it("passes over a locked scope in verify and answers its attestation as an unknown blob, never 500", async () => {
    const s = await scope();
    const locking = (name: string): Db | undefined => {
      if (name === "other") throw new ScopeLockedError("other", "quick-check-failed");
      return name === "acme" ? s.db : undefined;
    };
    const channel = app(s.db, ["other", "acme"], locking);
    const next = await channel.request("/keyholder/v1/verify", { headers: headers("GET", "/keyholder/v1/verify") });
    expect(next.status).toBe(200);
    expect(VerifyTask.parse(await next.json()).scope).toBe("acme");
    const foreign = signStatement(alwaysOnKey, ATTEST, attestation(s.standard, { scope: "other" }));
    const locked = await post(channel, { statement: Buffer.from(foreign.bytes).toString("utf8"), signature: foreign.signature });
    const outside = signStatement(alwaysOnKey, ATTEST, attestation(s.standard, { scope: "gamma" }));
    const unknown = await post(channel, { statement: Buffer.from(outside.bytes).toString("utf8"), signature: outside.signature });
    expect(locked.status).toBe(400);
    expect(await locked.text()).toBe(await unknown.text());
    expect(unknown.status).toBe(400);
  });

  it("the doctor report hangs on the ops socket only: the public app and the channel never answer it", async () => {
    const s = await scope();
    const env = devEnv();
    const pub = devApp(env);
    try {
      for (const token of [undefined, env.GROUNDNOTE_OPS_TOKEN, env.GROUNDNOTE_DEV_MCP_TOKEN]) {
        const answer = await pub.app.request("/ops/sealed/acme/verification", { headers: token === undefined ? {} : { authorization: `Bearer ${token}` } });
        expect([401, 404], String(answer.status)).toContain(answer.status);
      }
    } finally {
      pub.close();
    }
    const channel = await app(s.db).request("/ops/sealed/acme/verification", { headers: headers("GET", "/ops/sealed/acme/verification") });
    expect(channel.status).toBe(401);
    expect(await channel.json()).toEqual({ error: "keyholder-auth" });
  });

  it("stays closed without the sealed channel: nothing listens, so neither route is reachable", async () => {
    const s = await scope();
    let read = 0;
    const channel = await openKeyholderChannel({
      listen: undefined,
      tls: () => {
        read += 1;
        return { ok: false, code: "sealed-channel-tls-missing", detail: "none" };
      },
      deps: { gate: {} as ChannelGate, presence: new ChannelPresence(), scopes: ["acme"], epochs: () => [], scopeDb: () => s.db, callers: new CallerStore(30_000), journals: testJournals(), integrity: { report: () => ({ ok: false, code: "sealed-manifest-report-missing", reason: "absent" }), manifest: () => null }, log: jsonLogger(() => undefined) },
    });
    expect(channel).toEqual({ status: { state: "off" }, listener: null, detail: null });
    expect(read).toBe(0);
  });
});

describe("scope before existence (16.14 4e-1, S1)", () => {
  const PIN_NOW = new Date("2026-11-10T10:01:00Z");
  const BOTH = SealedConfig.parse({ scopes: { acme: { tier: "standard" }, beta: { tier: "standard" } }, kinds: { "tax-id": { form: "value", min_tier: "strict" }, "id-card-no": { form: "value", valid_until: true } } });

  /** Scope `beta` with its own chains, whose always-on holder is another invented one. */
  async function foreignScope(beta: Db): Promise<void> {
    const ctx = { ...CHAIN_CTX, scope: "beta" };
    const other = recipientEntry("always-on", tagRecipient(), sshKey("ed25519").publicKey);
    for (const set of [{ ...strictSet(keys, 1), scope: "beta" }, { ...standardSet(keys, 1, 1), scope: "beta", recipients: [keys.interactive, other, keys.recoveryHolder] }]) {
      expect((await submitEpoch({ db: beta, ctx, scopeTier: "standard", signed: signStatement(keys.online, "groundnote-sealed-set", set), now: PIN_NOW })).ok).toBe(true);
      const confirm = { v: 1, instance: "inst-a", scope: "beta", tier: set.tier, epoch: set.epoch, set_sha256: epochSha256(canonicalJson(set)), holder: keys.interactive.holder, at: "2026-11-10T10:00:00Z" };
      expect((await submitPinConfirm({ db: beta, ctx, tier: set.tier, epoch: set.epoch, signed: signStatement(keys.interactiveKey, "groundnote-sealed-pin", confirm), now: PIN_NOW })).ok).toBe(true);
    }
  }

  it("answers a foreign scope, a scope outside sealed.scopes, an unknown version, a foreign chain and a holder without a chain byte for byte alike, without ssh-keygen", async () => {
    const f = graphFixture();
    fixtures.push(f);
    await pinEpoch(f.db, keys, strictSet(keys, 1, { "tax-id": "strict" }));
    await pinEpoch(f.db, keys, standardSet(keys, 1, 1));
    const strict = await seal(f.db, seedEntity(f.db, { name: "Erika Beispiel", type: "person", status: "active" }), "tax-id", new Date("2026-11-10T07:00:00.000Z"));
    const beta = f.stores.scopes.open("beta");
    await foreignScope(beta);
    const betaSeal: SealContext = { scope: "beta", scopeTier: "standard", config: BOTH };
    const foreign = await seal(beta, seedEntity(beta, { name: "Max Muster", type: "person", status: "active" }, "beta"), "id-card-no", new Date("2026-11-10T08:00:00.000Z"), betaSeal);

    const lonely = holderId();
    const lonelyAuth = sshKey("ed25519");
    const attestSpawns: unknown[] = [];
    const gate: ChannelGate = {
      instance: "inst-a",
      keygen: KEYGEN,
      holder: (id) => (id === alwaysOn ? { auth_key: authKey.publicKey, revoked: false } : id === lonely ? { auth_key: lonelyAuth.publicKey, revoked: false } : undefined),
      nonces: new NonceWindow(),
      strangers: new StrangerChecks(),
      budget: new SpawnBudget(),
      verify: (input) => {
        if (input.namespace === ATTEST) attestSpawns.push(input.signers);
        return verifySshSignature(input);
      },
      now: () => NOW,
      startedAt: new Date(NOW.getTime() - 60 * 60_000),
      chainKeys: () => new Set(),
    };
    const scopeDb = (name: string): Db | undefined => (name === "acme" ? f.db : name === "beta" ? beta : undefined);
    const channel = createKeyholderChannelApp({ gate, presence: new ChannelPresence(), scopes: ["acme", "beta"], epochs: () => [], scopeDb, peer: () => "10.0.0.7", callers: new CallerStore(30_000), journals: testJournals(), integrity: { report: () => ({ ok: false, code: "sealed-manifest-report-missing", reason: "absent" }), manifest: () => null }, log: jsonLogger(() => undefined) });

    async function send(holder: string, auth: SshTestKey, statement: Record<string, unknown>): Promise<{ status: number; text: string }> {
      const signed = signStatement(alwaysOnKey, ATTEST, statement);
      const body = Buffer.from(JSON.stringify({ statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature }), "utf8");
      const path = "/keyholder/v1/attestations";
      const message = Buffer.from(canonicalJson({ v: 1, instance: "inst-a", holder, method: "POST", path, body_sha256: sha256Hex(body), at: NOW.toISOString(), nonce: randomBytes(32).toString("hex") }), "utf8");
      const signature = Buffer.from(sshSign(auth, SEALED_CHANNEL_NAMESPACE, message), "utf8").toString("base64");
      const response = await channel.request(path, { method: "POST", body, headers: { [CHANNEL_MESSAGE_HEADER]: message.toString("base64"), [CHANNEL_SIGNATURE_HEADER]: signature } });
      return { status: response.status, text: await response.text() };
    }

    const answers = [
      await send(alwaysOn, authKey, attestation(foreign, { scope: "beta" })),
      await send(alwaysOn, authKey, attestation(foreign, { scope: "gamma" })),
      await send(alwaysOn, authKey, attestation(strict, { sid: "s9999" })),
      await send(alwaysOn, authKey, attestation(strict)),
      await send(lonely, lonelyAuth, attestation(strict, { holder: lonely })),
    ];
    expect(answers).toEqual(Array.from({ length: 5 }, () => ({ status: 400, text: JSON.stringify({ error: "sealed-attest-invalid", reason: "sealed-attest-unknown" }) })));
    expect(attestSpawns).toEqual([]);
    expect(checks(f.db) + checks(beta)).toBe(0);
  });
});
