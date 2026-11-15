import { beforeAll, describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { migrate } from "../../src/db/migrate.js";
import { opsMigrations } from "../../src/db/migrations/ops/index.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import type { PinnedChains } from "../../src/sealed/chain.js";
import { sealingHead } from "../../src/sealed/chain-store.js";
import type { ManifestContext } from "../../src/sealed/manifest.js";
import { draftManifest, newestManifest, submitManifest, type ManifestSubmit } from "../../src/sealed/manifest-store.js";
import { verifySshSignature } from "../../src/sealed/ssh-signature.js";
import type { SealedManifest } from "../../src/sealed/statements.js";
import { KEYGEN, signStatement } from "../helpers/sealed-keys.js";
import { report } from "../support/integrity.js";
import { emptyScope } from "../support/redaction.js";
import { chainKeys, pinEpoch, standardSet, strictSet, type ChainKeys } from "../support/sealed-chain.js";

// The host's store of the integrity manifest (architecture.md §16.16, 4f-1c) over chains stored by the real chain store.
// Keys are made by ssh-keygen in a tmpdir; every value is invented.

const NS = "groundnote-sealed-manifest";
const NOW = new Date("2026-11-10T10:05:00.000Z");
let acmeKeys: ChainKeys;
let betaKeys: ChainKeys;

beforeAll(async () => {
  acmeKeys = await chainKeys();
  betaKeys = await chainKeys();
});

function opsDb(): Db {
  const db = openConnection(":memory:", { mustExist: false });
  migrate(db, opsMigrations, (v) => {
    db.prepare("INSERT INTO meta (singleton, schema_version, created_at) VALUES (1, ?, ?)").run(v, NOW.toISOString());
  });
  return db;
}

interface Scene {
  ops: Db;
  scopes: Map<string, Db>;
  acme: Db;
  heads(): Map<string, PinnedChains>;
  spawns: number;
  ctx: ManifestContext;
}

/** `acme` with strict epoch 1 and standard epoch 1, `beta` with strict epoch 1, each pinned. */
async function scene(): Promise<Scene> {
  const acme = emptyScope();
  await pinEpoch(acme, acmeKeys, strictSet(acmeKeys, 1));
  await pinEpoch(acme, acmeKeys, standardSet(acmeKeys, 1, 1));
  const beta = openConnection(":memory:", { mustExist: false });
  migrate(beta, scopeMigrations, (v) => {
    beta.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'beta', ?, ?)").run(v, NOW.toISOString());
  });
  await pinEpoch(beta, betaKeys, { ...strictSet(betaKeys, 1), scope: "beta" });
  const scopes = new Map([["acme", acme], ["beta", beta]]);
  const s: Scene = {
    ops: opsDb(),
    scopes,
    acme,
    heads: () => new Map([...scopes].map(([scope, db]) => [scope, sealingHead(db)])),
    spawns: 0,
    ctx: {
      keygen: KEYGEN,
      instance: "inst-a",
      now: NOW,
      verify: (input) => {
        s.spawns += 1;
        return verifySshSignature(input);
      },
    },
  };
  return s;
}

function draft(s: Scene): SealedManifest {
  const drafted = draftManifest({ ops: s.ops, instance: "inst-a", report: report("2026-11-10T10:00:00Z"), heads: s.heads(), now: NOW });
  if (!drafted.ok) throw new Error(drafted.code);
  return JSON.parse(drafted.statement) as SealedManifest;
}

function signedBy(manifest: SealedManifest, signers: Record<string, ChainKeys>): Pick<ManifestSubmit, "statement" | "signatures"> {
  const entries = Object.entries(signers).map(([scope, keys]) => ({ scope, signed: signStatement(keys.online, NS, manifest) }));
  const statement = Buffer.from(entries[0]?.signed.bytes ?? signStatement(acmeKeys.online, NS, manifest).bytes).toString("utf8");
  return { statement, signatures: entries.map(({ scope, signed }) => ({ scope, signature: signed.signature })) };
}

function submit(s: Scene, signed: Pick<ManifestSubmit, "statement" | "signatures">, change: Partial<ManifestSubmit> = {}): ReturnType<typeof submitManifest> {
  return submitManifest({ ops: s.ops, ctx: s.ctx, heads: () => s.heads(), holderKeys: () => [], ...signed, ...change });
}

const BOTH = (): Record<string, ChainKeys> => ({ acme: acmeKeys, beta: betaKeys });

describe("the manifest's draft", () => {
  it("is the canonical manifest of the report with the next seq and every scope's heads", async () => {
    const s = await scene();
    const manifest = draft(s);
    const acme = sealingHead(s.acme);
    expect(manifest).toMatchObject({ v: 1, instance: "inst-a", seq: 1, at: NOW.toISOString(), values: report("2026-11-10T10:00:00Z").values });
    expect(manifest.epochs.map((entry) => [entry.scope, entry.tier, entry.epoch])).toEqual([["acme", "standard", 1], ["acme", "strict", 1], ["beta", "strict", 1]]);
    expect(manifest.epochs[1]?.sha256).toBe(acme.strict?.sha256);
  });

  it("is sealed-no-sealing-head without any strict head", () => {
    expect(draftManifest({ ops: opsDb(), instance: "inst-a", report: report("2026-11-10T10:00:00Z"), heads: new Map([["acme", {}]]), now: NOW })).toEqual({ ok: false, code: "sealed-no-sealing-head" });
  });

  it("is sealed-statement-invalid beyond the manifest's 32 KiB", async () => {
    const s = await scene();
    const base = report("2026-11-10T10:00:00Z");
    const sshd = Array.from({ length: 10 }, (_, i) => ({ path: `/${String.fromCharCode(97 + i)}${"x".repeat(3500)}`, sha256: "6".repeat(64) }));
    const large = { ...base, values: { ...base.values, files: { ...base.values.files, sshd } } };
    expect(draftManifest({ ops: s.ops, instance: "inst-a", report: large, heads: s.heads(), now: NOW })).toEqual({ ok: false, code: "sealed-statement-invalid" });
  });
});

describe("the manifest's submit", () => {
  it("stores a manifest signed for every scope with a strict head, and answers it as the newest", async () => {
    const s = await scene();
    const signed = signedBy(draft(s), BOTH());
    expect(await submit(s, signed)).toMatchObject({ ok: true, seq: 1 });
    expect(newestManifest(s.ops)).toMatchObject({ seq: 1, statement: signed.statement, submitted_at: NOW.toISOString(), signatures: signed.signatures });
    expect(s.spawns).toBe(2);
  });

  it("refuses a scope missing, a scope too many, a scope twice and no signature, storing nothing", async () => {
    const s = await scene();
    const manifest = draft(s);
    const both = signedBy(manifest, BOTH());
    const code = { ok: false, code: "sealed-manifest-scope-signature" };
    expect(await submit(s, signedBy(manifest, { acme: acmeKeys }))).toEqual(code);
    expect(await submit(s, { ...both, signatures: [...both.signatures, { scope: "gamma", signature: both.signatures[0]?.signature ?? "" }] })).toEqual(code);
    expect(await submit(s, { ...both, signatures: [both.signatures[0] ?? { scope: "", signature: "" }, both.signatures[0] ?? { scope: "", signature: "" }] })).toEqual(code);
    expect(await submit(s, { ...both, signatures: [] })).toEqual(code);
    const onlyAcme = { ...manifest, epochs: manifest.epochs.filter((entry) => entry.scope === "acme") };
    expect(await submit(s, signedBy(onlyAcme, BOTH()))).toEqual(code);
    expect(s.spawns).toBe(0);
    expect(newestManifest(s.ops)).toBeNull();
  });

  it("refuses the signer of another scope", async () => {
    const s = await scene();
    const manifest = draft(s);
    const crossed = signedBy(manifest, { acme: acmeKeys, beta: acmeKeys });
    expect(await submit(s, crossed)).toMatchObject({ ok: false, code: expect.stringMatching(/^sealed-(not-a-signer|signature-invalid)$/) as unknown });
    expect(newestManifest(s.ops)).toBeNull();
  });

  it("refuses a seq at or below the stored one, the same bytes again included", async () => {
    const s = await scene();
    const first = signedBy(draft(s), BOTH());
    expect(await submit(s, first)).toMatchObject({ ok: true });
    expect(await submit(s, first)).toEqual({ ok: false, code: "sealed-manifest-seq" });
    const second = draft(s);
    expect(second.seq).toBe(2);
    expect(await submit(s, signedBy({ ...second, seq: 1 }, BOTH()))).toEqual({ ok: false, code: "sealed-manifest-seq" });
    expect(await submit(s, signedBy(second, BOTH()))).toMatchObject({ ok: true, seq: 2 });
  });

  it("takes only the seq one above the stored one, so a far seq cannot close the range", async () => {
    const s = await scene();
    const manifest = draft(s);
    expect(await submit(s, signedBy({ ...manifest, seq: 2 ** 31 - 1 }, BOTH()))).toEqual({ ok: false, code: "sealed-manifest-seq" });
    expect(await submit(s, signedBy({ ...manifest, seq: 2 }, BOTH()))).toEqual({ ok: false, code: "sealed-manifest-seq" });
    expect(s.spawns).toBe(0);
    expect(await submit(s, signedBy(manifest, BOTH()))).toMatchObject({ ok: true, seq: 1 });
  });

  it("refuses before a spawn: another hash at a head's epoch as sealed-chain-fork, another or a missing epoch as sealed-head-moved", async () => {
    const s = await scene();
    const manifest = draft(s);
    const withoutStandard = { ...manifest, epochs: manifest.epochs.filter((entry) => entry.tier === "strict") };
    const otherHash = { ...manifest, epochs: manifest.epochs.map((entry) => (entry.scope === "beta" ? { ...entry, sha256: "f".repeat(64) } : entry)) };
    const otherEpoch = { ...manifest, epochs: manifest.epochs.map((entry) => (entry.scope === "beta" ? { ...entry, epoch: 2, sha256: "f".repeat(64) } : entry)) };
    expect(await submit(s, signedBy(withoutStandard, BOTH()))).toEqual({ ok: false, code: "sealed-head-moved" });
    expect(await submit(s, signedBy(otherEpoch, BOTH()))).toEqual({ ok: false, code: "sealed-head-moved" });
    expect(await submit(s, signedBy(otherHash, BOTH()))).toEqual({ ok: false, code: "sealed-chain-fork" });
    expect(s.spawns).toBe(0);
  });

  it("answers the fork first: a fork in beta beside a moved head in acme is sealed-chain-fork", async () => {
    const s = await scene();
    const manifest = draft(s);
    await pinEpoch(s.acme, acmeKeys, strictSet(acmeKeys, 2));
    const forked = { ...manifest, epochs: manifest.epochs.map((entry) => (entry.scope === "beta" ? { ...entry, sha256: "f".repeat(64) } : entry)) };
    expect(await submit(s, signedBy(forked, BOTH()))).toEqual({ ok: false, code: "sealed-chain-fork" });
    expect(s.spawns).toBe(0);
  });

  it("refuses with sealed-head-moved when a scope got its first strict head after the draft", async () => {
    const s = await scene();
    const early = new Map([...s.heads()].filter(([scope]) => scope === "acme"));
    const drafted = draftManifest({ ops: s.ops, instance: "inst-a", report: report("2026-11-10T10:00:00Z"), heads: early, now: NOW });
    if (!drafted.ok) throw new Error(drafted.code);
    expect(await submit(s, signedBy(JSON.parse(drafted.statement) as SealedManifest, { acme: acmeKeys }))).toEqual({ ok: false, code: "sealed-head-moved" });
    expect(s.spawns).toBe(0);
  });

  it("refuses a statement over 32 KiB before parsing it, beside the route's schema", async () => {
    const s = await scene();
    const signed = signedBy(draft(s), BOTH());
    expect(await submit(s, { ...signed, statement: `${signed.statement}${" ".repeat(32_768)}` })).toEqual({ ok: false, code: "sealed-statement-invalid" });
    expect(s.spawns).toBe(0);
  });

  it("refuses a signer that became a holder's key between the check and the write", async () => {
    const s = await scene();
    const signed = signedBy(draft(s), BOTH());
    let reads = 0;
    const holderKeys = (): string[] => (++reads === 1 ? [] : [betaKeys.online.publicKey]);
    expect(await submit(s, signed, { holderKeys })).toEqual({ ok: false, code: "sealed-not-a-signer" });
    expect([reads, s.spawns]).toEqual([2, 2]);
    expect(newestManifest(s.ops)).toBeNull();
  });

  it("refuses another instance, a future at, bytes not canonical, all before a spawn", async () => {
    const s = await scene();
    const manifest = draft(s);
    expect(await submit(s, signedBy({ ...manifest, instance: "inst-b" }, BOTH()))).toEqual({ ok: false, code: "sealed-wrong-instance" });
    expect(await submit(s, signedBy({ ...manifest, at: "2026-11-10T11:00:00.000Z" }, BOTH()))).toEqual({ ok: false, code: "sealed-statement-future" });
    const signed = signedBy(manifest, BOTH());
    expect(await submit(s, { ...signed, statement: `${signed.statement} ` })).toEqual({ ok: false, code: "sealed-statement-not-canonical" });
    expect(s.spawns).toBe(0);
  });

  it("refuses with sealed-head-moved when a strict epoch is pinned between the check and the write", async () => {
    const s = await scene();
    const signed = signedBy(draft(s), BOTH());
    const verify = s.ctx.verify;
    let moved = false;
    s.ctx.verify = async (input) => {
      if (!moved) {
        moved = true;
        await pinEpoch(s.acme, acmeKeys, strictSet(acmeKeys, 2));
      }
      return verify(input);
    };
    expect(await submit(s, signed)).toEqual({ ok: false, code: "sealed-head-moved" });
    expect(newestManifest(s.ops)).toBeNull();
  });

  it("does not count a signer whose key is also a holder's", async () => {
    const s = await scene();
    const signed = signedBy(draft(s), BOTH());
    expect(await submit(s, signed, { holderKeys: () => [acmeKeys.online.publicKey] })).toMatchObject({ ok: false });
    expect(newestManifest(s.ops)).toBeNull();
  });
});
