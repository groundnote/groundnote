import { randomBytes } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { SealedConfig } from "../../src/config/sealed.js";
import type { Db } from "../../src/db/connection.js";
import { CHANNEL_BODY_LIMIT, createKeyholderChannelApp } from "../../src/http/keyholder-channel.js";
import { encryptToRecipients } from "../../src/keys/age.js";
import { jsonLogger } from "../../src/log.js";
import { CallerStore } from "../../src/sealed/caller-store.js";
import { canonicalJson, encryptionRecipients, epochSha256 } from "../../src/sealed/chain.js";
import { sealingHead } from "../../src/sealed/chain-store.js";
import {
  CHANNEL_MESSAGE_HEADER,
  CHANNEL_SIGNATURE_HEADER,
  ChannelPresence,
  NonceWindow,
  RESEAL_BLOB_PATH,
  RESEAL_END,
  RESEAL_END_PATH,
  RESEAL_MAP,
  RESEAL_START,
  RESEAL_START_PATH,
  ResealAnswer,
  ResealEndAnswer,
  sha256Hex,
  SpawnBudget, StrangerChecks,
  type ChannelGate,
} from "../../src/sealed/channel.js";
import { nextResealItem, ResealSkips, submitEnd, submitMap, submitStart, type ResealContext } from "../../src/sealed/reseal.js";
import { SEALED_CHANNEL_NAMESPACE, verifySshSignature } from "../../src/sealed/ssh-signature.js";
import type { RecipientSet } from "../../src/sealed/statements.js";
import { commitSeal, prepareSeal, type SealContext } from "../../src/sealed/store.js";
import { graphFixture, seedEntity, type GraphFixture } from "../graph/support.js";
import { KEYGEN, recipientEntry, signStatement, sshKey, sshSign, tagRecipient, type SshTestKey } from "../helpers/sealed-keys.js";
import { closeStores } from "../support/db.js";
import { testJournals } from "../support/journals.js";
import { chainKeys, pinEpoch, standardSet, strictSet, type ChainKeys } from "../support/sealed-chain.js";

// Re-seal on the host (architecture.md §16.14 4j, §16.19 4j-1). Invented holders, keys and values only (AGENTS.md); X25519
// and ed25519/ECDSA test keys, never a Secure Enclave key. No holder code: the tests sign as the holder would.

const NOW = new Date("2026-11-11T10:00:00.000Z");
const AT = "2026-11-11T09:59:00.000Z";
const RUN = "rs-abc123def456";
const CONFIG = SealedConfig.parse({
  scopes: { acme: { tier: "standard" } },
  kinds: { "tax-id": { form: "value", min_tier: "strict" }, "id-card-no": { form: "value", valid_until: true } },
});
const SEAL: SealContext = { scope: "acme", scopeTier: "standard", config: CONFIG };

let keys: ChainKeys;
let alwaysOnKey: SshTestKey;
let authKey: SshTestKey;
let alwaysOn: string;

beforeAll(() => {
  return chainKeys().then((base) => {
    alwaysOnKey = sshKey("ed25519");
    authKey = sshKey("ed25519");
    keys = { ...base, alwaysOn: recipientEntry("always-on", tagRecipient(), alwaysOnKey.publicKey) };
    alwaysOn = keys.alwaysOn.holder;
  });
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

interface Scope {
  db: Db;
  first: Blob;
  second: Blob;
  /** A `tax-id` value, sealed to the strict chain. */
  strict: Blob;
  person: string;
  head: RecipientSet;
}

async function seal(db: Db, person: string, at: Date, kind: "id-card-no" | "tax-id" = "id-card-no"): Promise<Blob> {
  const days = kind === "id-card-no" ? { validUntil: "2030-01-31" } : {};
  const prepared = await prepareSeal(db, SEAL, { kind, subject: { type: "entity", ref: `entity/${person}` }, content: { form: "value", value: "ERFUNDEN-0042" }, origin: "person", createdBy: "person:7", ...days }, { encrypt: encryptToRecipients });
  if (!prepared.ok) throw new Error(prepared.code);
  const committed = db.transaction(() => commitSeal(db, SEAL, prepared.prepared, at))();
  if (!committed.ok) throw new Error(committed.code);
  const row = db.prepare("SELECT blob_sha256 FROM sealed_blob WHERE entry_id = ?").get(committed.sealed.entryId) as { blob_sha256: string };
  return { sid: committed.sealed.sid, entryId: committed.sealed.entryId, sha256: row.blob_sha256 };
}

/** Two `standard` values sealed to standard epoch 1, then standard epoch 2 pinned: the sealing head a run re-seals to. */
async function scope(): Promise<Scope> {
  const f = graphFixture();
  fixtures.push(f);
  await pinEpoch(f.db, keys, strictSet(keys, 1, { "tax-id": "strict" }));
  await pinEpoch(f.db, keys, standardSet(keys, 1, 1));
  const person = seedEntity(f.db, { name: "Erika Beispiel", type: "person", status: "active" });
  const first = await seal(f.db, person, new Date("2026-11-10T08:00:00.000Z"));
  const second = await seal(f.db, person, new Date("2026-11-10T09:00:00.000Z"));
  const strict = await seal(f.db, person, new Date("2026-11-10T09:30:00.000Z"), "tax-id");
  const head = standardSet(keys, 2, 1);
  await pinEpoch(f.db, keys, head);
  return { db: f.db, first, second, strict, person, head };
}

/** A blob as the holder would encrypt it to `set`; here of an invented plaintext, since the host never decrypts. */
async function resealed(set: RecipientSet, marker: string): Promise<Buffer> {
  return encryptToRecipients(Buffer.from(marker, "utf8"), encryptionRecipients({ set, sha256: epochSha256(canonicalJson(set)) }));
}

function ctx(spawns: string[][] = []): ResealContext {
  return {
    instance: "inst-a",
    keygen: KEYGEN,
    verify: (input) => {
      spawns.push([...input.signers]);
      return verifySshSignature(input);
    },
  };
}

function start(s: Scope, change: Record<string, unknown> = {}): Record<string, unknown> {
  return { v: 1, instance: "inst-a", scope: "acme", holder: alwaysOn, run: RUN, tier: "standard", epoch: 2, set_sha256: epochSha256(canonicalJson(s.head)), started_at: AT, ...change };
}

function map(blob: Blob, upload: Uint8Array, change: Record<string, unknown> = {}): Record<string, unknown> {
  return { v: 1, instance: "inst-a", scope: "acme", holder: alwaysOn, run: RUN, sid: blob.sid, n: 1, old_sha256: blob.sha256, new_sha256: sha256Hex(upload), at: AT, ...change };
}

function end(change: Record<string, unknown> = {}): Record<string, unknown> {
  return { v: 1, instance: "inst-a", scope: "acme", holder: alwaysOn, run: RUN, count: 1, ended_at: AT, ...change };
}

async function started(s: Scope): Promise<void> {
  expect(await submitStart(s.db, ctx(), alwaysOn, signStatement(alwaysOnKey, RESEAL_START, start(s)), NOW)).toEqual({ ok: true, stored: true, run: RUN });
}

const count = (db: Db, table: string): number => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
const generations = (db: Db, blob: Blob): { gen: number; epoch: number }[] => db.prepare("SELECT gen, epoch FROM sealed_blob WHERE entry_id = ? ORDER BY gen").all(blob.entryId) as { gen: number; epoch: number }[];

describe("submitStart (16.19 4j-1)", () => {
  it("starts a run of the always-on holder to the standard sealing head, once; the same bytes again store nothing", async () => {
    const s = await scope();
    expect(sealingHead(s.db).standard?.set.epoch).toBe(2);
    const signed = signStatement(alwaysOnKey, RESEAL_START, start(s));
    const spawns: string[][] = [];
    expect(await submitStart(s.db, ctx(spawns), alwaysOn, signed, NOW)).toEqual({ ok: true, stored: true, run: RUN });
    expect(spawns).toEqual([[alwaysOnKey.publicKey]]);
    expect(await submitStart(s.db, ctx(spawns), alwaysOn, signed, NOW)).toEqual({ ok: true, stored: false, run: RUN });
    expect(spawns).toHaveLength(1);
    const other = signStatement(alwaysOnKey, RESEAL_START, start(s, { started_at: "2026-11-11T09:59:30.000Z" }));
    expect(await submitStart(s.db, ctx(), alwaysOn, other, NOW)).toEqual({ ok: false, code: "sealed-reseal-exists" });
    expect(s.db.prepare("SELECT id, tier, epoch, holder_id, received_at FROM sealed_reseal_run").all()).toEqual([{ id: RUN, tier: "standard", epoch: 2, holder_id: alwaysOn, received_at: NOW.toISOString() }]);
  });

  it("refuses a start to an epoch other than the sealing head, another set, strict, or by a holder that is not its always-on holder, without a spawn", async () => {
    const s = await scope();
    const spawns: string[][] = [];
    const cases: [Record<string, unknown>, SshTestKey, string, string][] = [
      [{ epoch: 1, set_sha256: epochSha256(canonicalJson(standardSet(keys, 1, 1))) }, alwaysOnKey, alwaysOn, "sealed-reseal-not-pinned"],
      [{ set_sha256: "e".repeat(64) }, alwaysOnKey, alwaysOn, "sealed-reseal-not-pinned"],
      [{ tier: "strict", epoch: 1, set_sha256: epochSha256(canonicalJson(strictSet(keys, 1, { "tax-id": "strict" }))) }, alwaysOnKey, alwaysOn, "sealed-reseal-not-pinned"],
      [{ holder: keys.interactive.holder }, keys.interactiveKey, keys.interactive.holder, "sealed-reseal-not-pinned"],
      [{ holder: keys.interactive.holder }, alwaysOnKey, alwaysOn, "sealed-reseal-holder"],
      [{ instance: "inst-b" }, alwaysOnKey, alwaysOn, "sealed-wrong-instance"],
      [{ started_at: "2026-11-11T10:05:01.000Z" }, alwaysOnKey, alwaysOn, "sealed-statement-future"],
    ];
    for (const [change, key, holder, code] of cases) {
      expect(await submitStart(s.db, ctx(spawns), holder, signStatement(key, RESEAL_START, start(s, change)), NOW), JSON.stringify(change)).toEqual({ ok: false, code });
    }
    expect(spawns).toEqual([]);
    expect(count(s.db, "sealed_reseal_run")).toBe(0);
  });

  it("checks the start with the signing_key, never the auth_key", async () => {
    const s = await scope();
    const spawns: string[][] = [];
    expect(await submitStart(s.db, ctx(spawns), alwaysOn, signStatement(authKey, RESEAL_START, start(s)), NOW)).toEqual({ ok: false, code: "sealed-not-a-signer" });
    expect(spawns).toEqual([[alwaysOnKey.publicKey]]);
    expect(count(s.db, "sealed_reseal_run")).toBe(0);
  });
});

describe("submitMap (16.19 4j-1)", () => {
  it("stores map and the next generation in one transaction, in the run's epoch; the same map again stores nothing", async () => {
    const s = await scope();
    await started(s);
    const upload = await resealed(s.head, "erfunden neu versiegelt");
    const signed = signStatement(alwaysOnKey, RESEAL_MAP, map(s.first, upload));
    const spawns: string[][] = [];
    expect(await submitMap(s.db, ctx(spawns), alwaysOn, signed, upload, NOW)).toEqual({ ok: true, stored: true, run: RUN });
    expect(spawns).toEqual([[alwaysOnKey.publicKey]]);
    expect(generations(s.db, s.first)).toEqual([{ gen: 1, epoch: 1 }, { gen: 2, epoch: 2 }]);
    expect(s.db.prepare("SELECT run_id, entry_id, n, old_sha256, new_sha256, holder_id FROM sealed_reseal_map").all()).toEqual([
      { run_id: RUN, entry_id: s.first.entryId, n: 1, old_sha256: s.first.sha256, new_sha256: sha256Hex(upload), holder_id: alwaysOn },
    ]);
    expect(await submitMap(s.db, ctx(spawns), alwaysOn, signed, upload, NOW)).toEqual({ ok: true, stored: false, run: RUN });
    expect(spawns).toHaveLength(1);
    const other = signStatement(alwaysOnKey, RESEAL_MAP, map(s.first, upload, { at: "2026-11-11T09:59:30.000Z" }));
    expect(await submitMap(s.db, ctx(), alwaysOn, other, upload, NOW)).toEqual({ ok: false, code: "sealed-reseal-exists" });
    expect(count(s.db, "sealed_reseal_map")).toBe(1);
  });

  it("checks the map with the signing_key, never the auth_key, and stores nothing then", async () => {
    const s = await scope();
    await started(s);
    const upload = await resealed(s.head, "erfunden neu versiegelt");
    const spawns: string[][] = [];
    expect(await submitMap(s.db, ctx(spawns), alwaysOn, signStatement(authKey, RESEAL_MAP, map(s.first, upload)), upload, NOW)).toEqual({ ok: false, code: "sealed-not-a-signer" });
    expect(spawns).toEqual([[alwaysOnKey.publicKey]]);
    expect(generations(s.db, s.first)).toEqual([{ gen: 1, epoch: 1 }]);
    expect(count(s.db, "sealed_reseal_map")).toBe(0);
  });

  it("refuses an upload to another set than the sealing head's", async () => {
    const s = await scope();
    await started(s);
    const foreign = await resealed(strictSet(keys, 1, { "tax-id": "strict" }), "erfunden falscher Satz");
    expect(await submitMap(s.db, ctx(), alwaysOn, signStatement(alwaysOnKey, RESEAL_MAP, map(s.first, foreign)), foreign, NOW)).toEqual({ ok: false, code: "sealed-blob-stanza-count" });
    expect(generations(s.db, s.first)).toEqual([{ gen: 1, epoch: 1 }]);
  });

  it("refuses a map of another holder, of an unknown run, from a blob that is not current, or for other bytes, without a spawn", async () => {
    const s = await scope();
    await started(s);
    const upload = await resealed(s.head, "erfunden neu versiegelt");
    const spawns: string[][] = [];
    const cases: [Record<string, unknown>, Uint8Array, string, string][] = [
      [{ holder: keys.interactive.holder }, upload, alwaysOn, "sealed-reseal-map-invalid"],
      [{ holder: keys.interactive.holder }, upload, keys.interactive.holder, "sealed-reseal-map-invalid"],
      [{ run: "rs-zzzzzzzzzzzz" }, upload, alwaysOn, "sealed-reseal-map-invalid"],
      [{ old_sha256: "f".repeat(64) }, upload, alwaysOn, "sealed-reseal-map-invalid"],
      [{ sid: "s9999" }, upload, alwaysOn, "sealed-reseal-map-invalid"],
      [{}, Buffer.concat([upload, Buffer.from("x")]), alwaysOn, "sealed-reseal-map-invalid"],
    ];
    for (const [change, bytes, holder, code] of cases) {
      expect(await submitMap(s.db, ctx(spawns), holder, signStatement(alwaysOnKey, RESEAL_MAP, map(s.first, upload, change)), bytes, NOW), JSON.stringify(change)).toEqual({ ok: false, code });
    }
    expect(spawns).toEqual([]);
    expect(count(s.db, "sealed_reseal_map")).toBe(0);
  });

  it("refuses a map from a strict blob, and from a blob already in the run's epoch, without a spawn", async () => {
    const s = await scope();
    await started(s);
    const atHead = await seal(s.db, s.person, new Date("2026-11-10T11:00:00.000Z"));
    expect(generations(s.db, atHead)).toEqual([{ gen: 1, epoch: 2 }]);
    const spawns: string[][] = [];
    for (const blob of [s.strict, atHead]) {
      const upload = await resealed(s.head, `erfunden ${blob.sid}`);
      expect(await submitMap(s.db, ctx(spawns), alwaysOn, signStatement(alwaysOnKey, RESEAL_MAP, map(blob, upload)), upload, NOW), blob.sid).toEqual({ ok: false, code: "sealed-reseal-map-invalid" });
    }
    expect(spawns).toEqual([]);
    expect(count(s.db, "sealed_reseal_map")).toBe(0);
  });

  it("refuses a blob after the run's end, and a run whose epoch is no longer the sealing head", async () => {
    const s = await scope();
    await started(s);
    expect(await submitEnd(s.db, ctx(), alwaysOn, signStatement(alwaysOnKey, RESEAL_END, end({ count: 0 })), NOW)).toEqual({ ok: true, stored: true, run: RUN });
    const upload = await resealed(s.head, "erfunden neu versiegelt");
    expect(await submitMap(s.db, ctx(), alwaysOn, signStatement(alwaysOnKey, RESEAL_MAP, map(s.first, upload)), upload, NOW)).toEqual({ ok: false, code: "sealed-reseal-run-ended" });

    const t = await scope();
    await started(t);
    await pinEpoch(t.db, keys, standardSet(keys, 3, 1));
    const late = await resealed(t.head, "erfunden zu spät");
    expect(await submitMap(t.db, ctx(), alwaysOn, signStatement(alwaysOnKey, RESEAL_MAP, map(t.first, late)), late, NOW)).toEqual({ ok: false, code: "sealed-reseal-not-pinned" });
    expect(count(t.db, "sealed_reseal_map")).toBe(0);
  });
});

describe("submitEnd and the items of a run (16.19 4j-1, j4)", () => {
  it("serves the oldest blob below the run's epoch first, then the next, then none; a re-sealed blob carries its maps", async () => {
    const s = await scope();
    expect(nextResealItem(s.db, "acme", RUN, [])).toBeNull();
    await started(s);
    expect(nextResealItem(s.db, "acme", RUN, [])).toMatchObject({ scope: "acme", sid: s.first.sid, n: 1, epoch: 1, blob_sha256: s.first.sha256, valid_until: "2030-01-31", dates: null, maps: [] });
    expect(nextResealItem(s.db, "acme", RUN, [`${s.first.sid}@1`])?.sid).toBe(s.second.sid);
    const upload = await resealed(s.head, "erfunden neu versiegelt");
    const signed = signStatement(alwaysOnKey, RESEAL_MAP, map(s.first, upload));
    await submitMap(s.db, ctx(), alwaysOn, signed, upload, NOW);
    expect(nextResealItem(s.db, "acme", RUN, [])?.sid).toBe(s.second.sid);
    expect(nextResealItem(s.db, "acme", RUN, [`${s.second.sid}@1`])).toBeNull();
    // A later run in a later epoch serves the re-sealed blob with the map that leads to it.
    expect(await submitEnd(s.db, ctx(), alwaysOn, signStatement(alwaysOnKey, RESEAL_END, end()), NOW)).toMatchObject({ ok: true, stored: true });
    expect(nextResealItem(s.db, "acme", RUN, [])).toBeNull();
    const third = standardSet(keys, 3, 1);
    await pinEpoch(s.db, keys, third);
    const later = "rs-abc123def457";
    const begun = signStatement(alwaysOnKey, RESEAL_START, start(s, { run: later, epoch: 3, set_sha256: epochSha256(canonicalJson(third)) }));
    expect(await submitStart(s.db, ctx(), alwaysOn, begun, NOW)).toMatchObject({ ok: true, stored: true });
    expect(nextResealItem(s.db, "acme", later, [])).toMatchObject({ sid: s.first.sid, epoch: 2, blob_sha256: sha256Hex(upload), maps: [{ statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature }] });
  });

  it("takes one end per run, checked with the signing_key; the same bytes again store nothing", async () => {
    const s = await scope();
    expect(await submitEnd(s.db, ctx(), alwaysOn, signStatement(alwaysOnKey, RESEAL_END, end()), NOW)).toEqual({ ok: false, code: "sealed-reseal-run-unknown" });
    await started(s);
    expect(await submitEnd(s.db, ctx(), alwaysOn, signStatement(authKey, RESEAL_END, end()), NOW)).toEqual({ ok: false, code: "sealed-not-a-signer" });
    expect(await submitEnd(s.db, ctx(), keys.interactive.holder, signStatement(keys.interactiveKey, RESEAL_END, end({ holder: keys.interactive.holder })), NOW)).toEqual({ ok: false, code: "sealed-reseal-run-unknown" });
    const signed = signStatement(alwaysOnKey, RESEAL_END, end());
    expect(await submitEnd(s.db, ctx(), alwaysOn, signed, NOW)).toEqual({ ok: true, stored: true, run: RUN });
    expect(await submitEnd(s.db, ctx(), alwaysOn, signed, NOW)).toEqual({ ok: true, stored: false, run: RUN });
    expect(await submitEnd(s.db, ctx(), alwaysOn, signStatement(alwaysOnKey, RESEAL_END, end({ count: 2 })), NOW)).toEqual({ ok: false, code: "sealed-reseal-run-ended" });
    expect(s.db.prepare("SELECT run_id, count FROM sealed_reseal_run_end").all()).toEqual([{ run_id: RUN, count: 1 }]);
  });
});

describe("routes /keyholder/v1/reseal/{start,blob,end} (16.19 4j-1)", () => {
  function app(db: Db, scopes: readonly string[] = ["acme"], observeBody?: (body: Uint8Array) => void) {
    const gate: ChannelGate = {
      instance: "inst-a",
      keygen: KEYGEN,
      holder: (id) => (id === alwaysOn ? { auth_key: authKey.publicKey, revoked: false } : undefined),
      nonces: new NonceWindow(),
      strangers: new StrangerChecks(),
      budget: new SpawnBudget(),
      verify: verifySshSignature,
      now: () => NOW,
      startedAt: new Date(NOW.getTime() - 60 * 60_000),
      chainKeys: () => new Set(),
    };
    return createKeyholderChannelApp({ gate, presence: new ChannelPresence(), scopes, epochs: () => [], scopeDb: (name) => (name === "acme" ? db : undefined), peer: () => "10.0.0.7", callers: new CallerStore(30_000), journals: testJournals(), integrity: { report: () => ({ ok: false, code: "sealed-manifest-report-missing", reason: "absent" }), manifest: () => null }, log: jsonLogger(() => undefined), ...(observeBody === undefined ? {} : { observeBody }) });
  }

  function headersFor(path: string, bodySha256: string, key: SshTestKey = authKey): Record<string, string> {
    const message = { v: 1, instance: "inst-a", holder: alwaysOn, method: "POST", path, body_sha256: bodySha256, at: NOW.toISOString(), nonce: randomBytes(32).toString("hex") };
    const bytes = Buffer.from(canonicalJson(message), "utf8");
    return { [CHANNEL_MESSAGE_HEADER]: bytes.toString("base64"), [CHANNEL_SIGNATURE_HEADER]: Buffer.from(sshSign(key, SEALED_CHANNEL_NAMESPACE, bytes), "utf8").toString("base64") };
  }

  async function post(target: ReturnType<typeof app>, path: string, body: Uint8Array): Promise<Response> {
    return target.request(path, { method: "POST", body, headers: headersFor(path, sha256Hex(body)) });
  }

  /** A body of `total` bytes in chunks of 64 KiB, pulled only as the server reads it; `pulled` counts what it read. */
  function counted(total: number): { stream: ReadableStream<Uint8Array>; pulled: () => number } {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (pulled >= total) {
            controller.close();
            return;
          }
          pulled += CHANNEL_BODY_LIMIT;
          controller.enqueue(new Uint8Array(CHANNEL_BODY_LIMIT).fill(0x41));
        },
      },
      { highWaterMark: 0 },
    );
    return { stream, pulled: () => pulled };
  }

  it("reads nothing of an upload before the channel check: an unauthenticated large body is refused unread (S1)", async () => {
    const s = await scope();
    const observed: number[] = [];
    const channel = app(s.db, ["acme"], (body) => observed.push(body.length));
    for (const key of [sshKey("ed25519"), authKey]) {
      const body = counted(16 * CHANNEL_BODY_LIMIT);
      // signed by a key the host does not know, or naming another path than the one asked
      const path = key === authKey ? RESEAL_START_PATH : RESEAL_BLOB_PATH;
      const init = { method: "POST", body: body.stream, headers: headersFor(path, "0".repeat(64), key), duplex: "half" } as RequestInit;
      const answer = await channel.request(RESEAL_BLOB_PATH, init);
      expect([answer.status, await answer.json()]).toEqual([401, { error: "keyholder-auth" }]);
      expect(body.pulled()).toBeLessThanOrEqual(CHANNEL_BODY_LIMIT);
    }
    expect(observed).toEqual([]);
  });

  it("refuses an authenticated upload whose bytes are not the signed body_sha256, and stores nothing", async () => {
    const s = await scope();
    const channel = app(s.db);
    expect((await post(channel, RESEAL_START_PATH, signedBody(alwaysOnKey, RESEAL_START, start(s)))).status).toBe(201);
    const upload = await resealed(s.head, "erfunden neu versiegelt");
    const frame = Buffer.concat([signedBody(alwaysOnKey, RESEAL_MAP, map(s.first, upload)), Buffer.from("\n"), upload]);
    const other = Buffer.concat([frame, Buffer.from("x")]);
    const answer = await channel.request(RESEAL_BLOB_PATH, { method: "POST", body: other, headers: headersFor(RESEAL_BLOB_PATH, sha256Hex(frame)) });
    expect([answer.status, await answer.json()]).toEqual([401, { error: "keyholder-auth" }]);
    expect(generations(s.db, s.first)).toEqual([{ gen: 1, epoch: 1 }]);
  });

  it("takes a skip only of the run's next item, kept per scope and run", async () => {
    const s = await scope();
    const channel = app(s.db);
    expect((await post(channel, RESEAL_START_PATH, signedBody(alwaysOnKey, RESEAL_START, start(s)))).status).toBe(201);
    const skip = (blob: Blob): Buffer => Buffer.from(JSON.stringify({ run: RUN, scope: "acme", sid: blob.sid, n: 1, code: "sealed-dates-mismatch" }), "utf8");
    const notNext = await post(channel, RESEAL_BLOB_PATH, skip(s.second));
    expect([notNext.status, await notNext.json()]).toEqual([400, { error: "sealed-reseal-invalid", reason: "sealed-reseal-skip-invalid" }]);
    const taken = await post(channel, RESEAL_BLOB_PATH, skip(s.first));
    expect(ResealAnswer.parse(await taken.json()).next?.sid).toBe(s.second.sid);
    const again = await post(channel, RESEAL_BLOB_PATH, skip(s.first));
    expect([again.status, await again.json()]).toEqual([400, { error: "sealed-reseal-invalid", reason: "sealed-reseal-skip-invalid" }]);
    const skips = new ResealSkips();
    skips.add("acme", RUN, `${s.first.sid}@1`);
    expect([skips.of("acme", RUN), skips.of("beta", RUN)]).toEqual([[`${s.first.sid}@1`], []]);
    skips.drop("acme", RUN);
    expect(skips.of("acme", RUN)).toEqual([]);
  });

  const signedBody = (key: SshTestKey, namespace: string, statement: unknown): Buffer => {
    const signed = signStatement(key, namespace, statement);
    return Buffer.from(JSON.stringify({ statement: Buffer.from(signed.bytes).toString("utf8"), signature: signed.signature }), "utf8");
  };

  it("starts with the first item, takes a blob as a frame and a skip without an upload, each answering the next item, and ends", async () => {
    const s = await scope();
    const channel = app(s.db);
    const begun = await post(channel, RESEAL_START_PATH, signedBody(alwaysOnKey, RESEAL_START, start(s)));
    expect(begun.status).toBe(201);
    const first = ResealAnswer.parse(await begun.json());
    expect(first).toMatchObject({ run: RUN, stored: true, next: { sid: s.first.sid, blob_sha256: s.first.sha256 } });
    expect(Buffer.from(first.next?.blob ?? "", "base64").subarray(0, 22).toString("utf8")).toBe("age-encryption.org/v1\n");

    const upload = await resealed(s.head, "erfunden neu versiegelt");
    const frame = Buffer.concat([signedBody(alwaysOnKey, RESEAL_MAP, map(s.first, upload)), Buffer.from("\n"), upload]);
    const stored = await post(channel, RESEAL_BLOB_PATH, frame);
    expect(stored.status).toBe(201);
    expect(ResealAnswer.parse(await stored.json())).toMatchObject({ stored: true, next: { sid: s.second.sid } });
    expect(generations(s.db, s.first)).toEqual([{ gen: 1, epoch: 1 }, { gen: 2, epoch: 2 }]);

    const skip = Buffer.from(JSON.stringify({ run: RUN, scope: "acme", sid: s.second.sid, n: 1, code: "sealed-dates-mismatch" }), "utf8");
    const skipped = await post(channel, RESEAL_BLOB_PATH, skip);
    expect(skipped.status).toBe(200);
    expect(ResealAnswer.parse(await skipped.json())).toEqual({ run: RUN, stored: false, next: null });
    expect(generations(s.db, s.second)).toEqual([{ gen: 1, epoch: 1 }]);

    const ended = await post(channel, RESEAL_END_PATH, signedBody(alwaysOnKey, RESEAL_END, end()));
    expect(ended.status).toBe(201);
    expect(ResealEndAnswer.parse(await ended.json())).toEqual({ run: RUN, stored: true });
    const after = await post(channel, RESEAL_BLOB_PATH, skip);
    expect(after.status).toBe(409);
    expect(await after.json()).toEqual({ error: "sealed-reseal-run-ended" });
  });

  it("answers each refusal with its code: not pinned and exists as 409, the signature code as it is, every other as the reason", async () => {
    const s = await scope();
    const channel = app(s.db);
    const notPinned = await post(channel, RESEAL_START_PATH, signedBody(alwaysOnKey, RESEAL_START, start(s, { epoch: 1 })));
    expect([notPinned.status, await notPinned.json()]).toEqual([409, { error: "sealed-reseal-not-pinned" }]);
    const byAuth = await post(channel, RESEAL_START_PATH, signedBody(authKey, RESEAL_START, start(s)));
    expect([byAuth.status, await byAuth.json()]).toEqual([400, { error: "sealed-not-a-signer" }]);
    expect((await post(channel, RESEAL_START_PATH, signedBody(alwaysOnKey, RESEAL_START, start(s)))).status).toBe(201);
    const exists = await post(channel, RESEAL_START_PATH, signedBody(alwaysOnKey, RESEAL_START, start(s, { started_at: "2026-11-11T09:59:30.000Z" })));
    expect([exists.status, await exists.json()]).toEqual([409, { error: "sealed-reseal-exists" }]);
    const upload = await resealed(s.head, "erfunden neu versiegelt");
    const foreign = Buffer.concat([signedBody(alwaysOnKey, RESEAL_MAP, map(s.first, upload, { old_sha256: "f".repeat(64) })), Buffer.from("\n"), upload]);
    const invalid = await post(channel, RESEAL_BLOB_PATH, foreign);
    expect([invalid.status, await invalid.json()]).toEqual([400, { error: "sealed-reseal-invalid", reason: "sealed-reseal-map-invalid" }]);
    const unknownRun = await post(channel, RESEAL_BLOB_PATH, Buffer.from(JSON.stringify({ run: "rs-zzzzzzzzzzzz", scope: "acme", sid: s.first.sid, n: 1, code: "sealed-release-hash-pin" }), "utf8"));
    expect([unknownRun.status, await unknownRun.json()]).toEqual([400, { error: "sealed-reseal-invalid", reason: "sealed-reseal-run-unknown" }]);
    const empty = await post(channel, RESEAL_BLOB_PATH, Buffer.concat([signedBody(alwaysOnKey, RESEAL_MAP, map(s.first, upload)), Buffer.from("\n")]));
    expect([empty.status, await empty.json()]).toEqual([400, { error: "validation-failed" }]);
    const outside = await post(app(s.db, []), RESEAL_START_PATH, signedBody(alwaysOnKey, RESEAL_START, start(s, { run: "rs-abc123def458" })));
    expect([outside.status, await outside.json()]).toEqual([409, { error: "sealed-reseal-not-pinned" }]);
    expect(count(s.db, "sealed_reseal_map")).toBe(0);
  });

  it("takes an upload above the channel's limit on the blob path only", async () => {
    const s = await scope();
    const channel = app(s.db);
    expect((await post(channel, RESEAL_START_PATH, signedBody(alwaysOnKey, RESEAL_START, start(s)))).status).toBe(201);
    const large = await resealed(s.head, "x".repeat(CHANNEL_BODY_LIMIT + 1024));
    const frame = Buffer.concat([signedBody(alwaysOnKey, RESEAL_MAP, map(s.first, large)), Buffer.from("\n"), large]);
    expect(frame.length).toBeGreaterThan(CHANNEL_BODY_LIMIT);
    expect((await post(channel, RESEAL_BLOB_PATH, frame)).status).toBe(201);
    const tooLarge = await post(channel, RESEAL_END_PATH, Buffer.alloc(CHANNEL_BODY_LIMIT + 1, 0x20));
    expect([tooLarge.status, await tooLarge.json()]).toEqual([413, { error: "payload-too-large" }]);
  });
});
