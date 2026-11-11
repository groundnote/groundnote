import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../src/config/approval.js";
import { SealedConfig } from "../../src/config/sealed.js";
import type { Db } from "../../src/db/connection.js";
import { updateEntity } from "../../src/graph/entities.js";
import { loadEntity } from "../../src/graph/read.js";
import { decryptBuffer, encryptToRecipients, generateKey, type KeyIdentity } from "../../src/keys/age.js";
import { jsonLogger } from "../../src/log.js";
import { checkBlobStructure } from "../../src/sealed/blob-structure.js";
import { canonicalJson, encryptionRecipients, epochSha256, type SealedContext } from "../../src/sealed/chain.js";
import { sealingHead, submitEpoch, submitPinConfirm } from "../../src/sealed/chain-store.js";
import { parseEnvelope, sealEnvelope } from "../../src/sealed/envelope.js";
import { sealedMeta } from "../../src/sealed/meta.js";
import { holdsSealedRows, removedSealedScopes } from "../../src/sealed/scope-guard.js";
import type { Recipient, RecipientSet, StrictRecipientSet } from "../../src/sealed/statements.js";
import { appendConfirmedLabel, commitSeal, prepareSeal, type SealContext, type SealInput } from "../../src/sealed/store.js";
import { confirmedSameAs, currentSubject, labelConfirmed, nameGivenBy, type SubjectRow } from "../../src/sealed/subjects.js";
import { classifyLink } from "../../src/structure/policy/classify.js";
import { targetOf } from "../../src/structure/request.js";
import { archiveEntity, reviewStructure, type StructureContext } from "../../src/structure/review.js";
import { chainKeys, pinEpoch, standardSet, strictSet as supportStrictSet } from "../support/sealed-chain.js";
import { KEYGEN, recipientEntry, signStatement, sshKey, tagRecipient, type SshTestKey } from "../helpers/sealed-keys.js";
import { closeStores, insert } from "../support/db.js";
import { graphFixture, seedEntity, type GraphFixture } from "../graph/support.js";

// The store of PR 3b (architecture.md §16.13). Keys are made in a tmpdir; every value and name is invented.

const SET = "groundnote-sealed-set";
const PIN = "groundnote-sealed-pin";
const ctx: SealedContext = { keygen: KEYGEN, instance: "inst-a", scope: "acme" };
const AT = "2026-11-10T10:00:00Z";
const NOW = new Date("2026-11-10T10:01:00Z");
const VALUE = "ERFUNDEN-TESTWERT-0042";
const CONFIG = SealedConfig.parse({
  scopes: { acme: { tier: "standard" } },
  kinds: { "tax-id": { form: "value", min_tier: "strict" }, "id-card-no": { form: "value", valid_until: true }, "id-card-scan": { form: "document", min_tier: "strict" } },
});
const SEAL: SealContext = { scope: "acme", scopeTier: "standard", config: CONFIG };
const deps = { encrypt: encryptToRecipients };

let online: SshTestKey;
let recovery: SshTestKey;
let interactiveKey: SshTestKey;
let interactive: Extract<Recipient, { kind: "interactive" }>;
let recoveryHolder: Recipient;
let recoveryIdentity: KeyIdentity;

beforeAll(async () => {
  online = sshKey("ecdsa");
  recovery = sshKey("ed25519");
  interactiveKey = sshKey("ecdsa");
  interactive = recipientEntry("interactive", tagRecipient(), interactiveKey.publicKey);
  recoveryIdentity = await generateKey();
  recoveryHolder = recipientEntry("recovery", recoveryIdentity.recipient);
});

const fixtures: GraphFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) closeStores(f.stores);
});

function strictSet(epoch: number): StrictRecipientSet {
  return {
    v: 1, instance: "inst-a", scope: "acme", tier: "strict", epoch, created_at: AT, recipients: [interactive, recoveryHolder],
    signers: [{ key: online.publicKey, role: "online" }, { key: recovery.publicKey, role: "recovery" }], kind_floors: { "tax-id": "strict" },
  };
}

async function pinned(db: Db, set: RecipientSet): Promise<void> {
  expect((await submitEpoch({ db, ctx, scopeTier: "standard", signed: signStatement(online, SET, set), now: NOW })).ok).toBe(true);
  const confirm = { v: 1, instance: "inst-a", scope: "acme", tier: set.tier, epoch: set.epoch, set_sha256: epochSha256(canonicalJson(set)), holder: interactive.holder, at: AT };
  expect((await submitPinConfirm({ db, ctx, tier: set.tier, epoch: set.epoch, signed: signStatement(interactiveKey, PIN, confirm), now: NOW })).ok).toBe(true);
}

function scope(): GraphFixture & { person: string } {
  const f = graphFixture();
  fixtures.push(f);
  return { ...f, person: seedEntity(f.db, { name: "Erika Beispiel", type: "person", status: "active" }) };
}

function input(person: string, change: Partial<SealInput> = {}): SealInput {
  return { kind: "tax-id", subject: { type: "entity", ref: `entity/${person}` }, content: { form: "value", value: VALUE }, origin: "person", createdBy: "person:7", ...change };
}

async function seal(db: Db, value: SealInput): Promise<string> {
  const prepared = await prepareSeal(db, SEAL, value, deps);
  if (!prepared.ok) return prepared.code;
  const committed = db.transaction(() => commitSeal(db, SEAL, prepared.prepared, NOW))();
  return committed.ok ? committed.sealed.ref : committed.code;
}

const blobOf = (db: Db, entryId: string): { blob: Buffer; tier: string; epoch: number } =>
  db.prepare("SELECT blob, tier, epoch FROM sealed_blob WHERE entry_id = ?").get(entryId) as { blob: Buffer; tier: string; epoch: number };

function context(f: GraphFixture): StructureContext {
  return { scope: "acme", grantId: "person:7", identity: "anna@example.org", now: NOW, zone: "Europe/Berlin", maxDepth: f.deps.graph.max_depth, approval: ApprovalConfig.parse({ mode: "autonomous" }), sealedScope: true, log: jsonLogger(() => undefined) };
}

function confirmSingle(f: GraphFixture, id: string): void {
  const row = loadEntity(f.db, id);
  const ref = `entity/${id}@${String(row?.version)}`;
  const target = targetOf(ref);
  if (target === null) throw new Error(ref);
  const result = reviewStructure(f.db, target, { target: ref, verdict: "confirm" }, context(f), "single");
  if (!result.ok) throw new Error(result.error.code);
}

describe("envelope", () => {
  it("pads a value with spaces to the next multiple of 256 bytes and parses only that", () => {
    const content = { v: 1 as const, scope: "acme", sid: "s0001", version: 1, kind: "tax-id", subject: { type: "external" as const, system: "crm", key: "k-1" }, form: "value" as const, value: VALUE };
    const bytes = sealEnvelope(content);
    expect(bytes.length).toBe(256);
    expect(sealEnvelope({ ...content, value: "x".repeat(300) }).length).toBe(512);
    expect(parseEnvelope(bytes)).toMatchObject({ ok: true, envelope: { ...content } });
    expect(parseEnvelope(bytes.subarray(0, 255))).toEqual({ ok: false, code: "sealed-envelope-invalid" });
    expect(parseEnvelope(Buffer.from(JSON.stringify({ ...content, pad: "" })))).toEqual({ ok: false, code: "sealed-envelope-invalid" });
  });
});

describe("prepareSeal and commitSeal", () => {
  it("seals nothing without a sealing head of the chain", async () => {
    const f = scope();
    expect(await seal(f.db, input(f.person))).toBe("sealed-no-sealing-head");
    expect(f.db.prepare("SELECT count(*) AS n FROM sealed_entry").get()).toEqual({ n: 0 });
  });

  it("puts a kind with min_tier strict in a standard scope on the strict chain, only to its sealing head; the test alone decrypts", async () => {
    const f = scope();
    await pinned(f.db, strictSet(1));
    expect(await seal(f.db, input(f.person, { kind: "id-card-no" }))).toBe("sealed-no-sealing-head");
    expect(await seal(f.db, input(f.person))).toBe("groundnote:sealed/acme/s0001@1");
    const stored = blobOf(f.db, "acme-s0001");
    expect(stored).toMatchObject({ tier: "strict", epoch: 1 });
    const head = sealingHead(f.db).strict;
    if (head === undefined) throw new Error("no head");
    expect(checkBlobStructure(stored.blob, head.set)).toMatchObject({ ok: true, structure: { x25519: 1, p256tag: 1 } });
    expect(encryptionRecipients(head)).toEqual([interactive.recipient, recoveryHolder.recipient]);
    const { plain } = await decryptBuffer(stored.blob, [recoveryIdentity]);
    expect(plain.length).toBe(256);
    expect(parseEnvelope(plain)).toMatchObject({
      ok: true, envelope: { scope: "acme", sid: "s0001", version: 1, kind: "tax-id", subject: { type: "entity", ref: `entity/${f.person}` }, form: "value", value: VALUE },
    });
    expect(f.db.prepare("SELECT size_bucket, media_type FROM sealed_version").get()).toEqual({ size_bucket: 256, media_type: null });
  });

  it("refuses when the head moves or the entry seq moves between prepare and commit", async () => {
    const f = scope();
    await pinned(f.db, strictSet(1));
    const first = await prepareSeal(f.db, SEAL, input(f.person), deps);
    const second = await prepareSeal(f.db, SEAL, input(f.person), deps);
    if (!first.ok || !second.ok) throw new Error("prepare");
    expect(commitSeal(f.db, SEAL, first.prepared, NOW).ok).toBe(true);
    expect(commitSeal(f.db, SEAL, second.prepared, NOW)).toEqual({ ok: false, code: "sealed-entry-moved" });
    const third = await prepareSeal(f.db, SEAL, input(f.person), deps);
    if (!third.ok) throw new Error("prepare");
    await pinned(f.db, strictSet(2));
    expect(commitSeal(f.db, SEAL, third.prepared, NOW)).toEqual({ ok: false, code: "sealed-head-moved" });
    expect(f.db.prepare("SELECT count(*) AS n FROM sealed_entry").get()).toEqual({ n: 1 });
  });

  it("checks kind, form, valid_until and subject", async () => {
    const f = scope();
    await pinned(f.db, strictSet(1));
    expect(await seal(f.db, input(f.person, { kind: "steuer" }))).toBe("sealed-kind-unknown");
    expect(await seal(f.db, input(f.person, { kind: "id-card-scan" }))).toBe("sealed-form-mismatch");
    expect(await seal(f.db, input(f.person, { validUntil: "2030-01-31" }))).toBe("sealed-valid-until-not-allowed");
    expect(await seal(f.db, input(f.person, { subject: { type: "unresolved" } }))).toBe("sealed-subject-unresolved");
    expect(await seal(f.db, input(f.person, { subject: { type: "entity", ref: "entity/acme-e9999" } }))).toBe("sealed-subject-unknown");
    const department = seedEntity(f.db, { name: "Vertrieb", type: "department", status: "active" });
    expect(await seal(f.db, input(f.person, { subject: { type: "entity", ref: `entity/${department}` } }))).toBe("sealed-subject-type");
  });

  it("writes the current name into row seq 1 without a confirmed name, else the confirmed one", async () => {
    const f = scope();
    await pinned(f.db, strictSet(1));
    await seal(f.db, input(f.person));
    expect(currentSubject(f.db, "acme-s0001", 1)).toMatchObject({ seq: 1, label: "Erika Beispiel" });
    confirmSingle(f, f.person);
    updateEntity(f.deps, { id: f.person, name: "Erika Muster", reason: "neuer Name" });
    await seal(f.db, input(f.person));
    expect(currentSubject(f.db, "acme-s0002", 1)).toMatchObject({ seq: 1, label: "Erika Beispiel" });
    expect(sealedMeta(f.db, "acme", "acme-s0002", 1)).toMatchObject({ status: "pending", confirmed: null, current: false, versions: 1, verified: "none", origin: "person", tier: "strict" });
  });
});

describe("sealed-subject and appendConfirmedLabel", () => {
  it("a person's single confirm of a new name appends one row where the label differs, the unchanged name none", async () => {
    const f = scope();
    await pinned(f.db, strictSet(1));
    await seal(f.db, input(f.person));
    confirmSingle(f, f.person);
    expect(currentSubject(f.db, "acme-s0001", 1)?.seq).toBe(1);
    expect(appendConfirmedLabel(f.db, f.person, "person:7", NOW)).toBe(0);
    updateEntity(f.deps, { id: f.person, name: "Erika Muster", reason: "neuer Name" });
    confirmSingle(f, f.person);
    expect(currentSubject(f.db, "acme-s0001", 1)).toMatchObject({ seq: 2, label: "Erika Muster" });
  });

  it("of two versions appends a row only to the one whose label differs", async () => {
    const f = scope();
    await pinned(f.db, strictSet(1));
    await seal(f.db, input(f.person));
    updateEntity(f.deps, { id: f.person, name: "Erika Muster", reason: "neuer Name" });
    await seal(f.db, input(f.person));
    expect(currentSubject(f.db, "acme-s0002", 1)).toMatchObject({ seq: 1, label: "Erika Muster" });
    confirmSingle(f, f.person);
    expect(currentSubject(f.db, "acme-s0001", 1)).toMatchObject({ seq: 2, label: "Erika Muster" });
    expect(currentSubject(f.db, "acme-s0002", 1)).toMatchObject({ seq: 1, label: "Erika Muster" });
    expect(f.db.prepare("SELECT count(*) AS n FROM sealed_version_subject").get()).toEqual({ n: 3 });
  });

  it("a revert appends no row, nor does a single confirm of the reverted name", async () => {
    const f = scope();
    await pinned(f.db, strictSet(1));
    await seal(f.db, input(f.person));
    confirmSingle(f, f.person);
    updateEntity(f.deps, { id: f.person, name: "Erika Muster", reason: "neuer Name" });
    const pending = loadEntity(f.db, f.person);
    const ref = `entity/${f.person}@${String(pending?.version)}`;
    const target = targetOf(ref);
    if (target === null) throw new Error(ref);
    expect(reviewStructure(f.db, target, { target: ref, verdict: "revert", reason: "falscher Name" }, context(f), "single").ok).toBe(true);
    expect(loadEntity(f.db, f.person)).toMatchObject({ name: "Erika Beispiel", change: "revert" });
    expect(currentSubject(f.db, "acme-s0001", 1)).toMatchObject({ seq: 1, label: "Erika Beispiel" });
    confirmSingle(f, f.person);
    expect(f.db.prepare("SELECT count(*) AS n FROM sealed_version_subject").get()).toEqual({ n: 1 });
  });

  it("follows a merge through no ended same_as link", () => {
    const f = scope();
    const other = seedEntity(f.db, { name: "E. Beispiel", type: "person", status: "active" });
    insert(f.db, "link", { seq: 1, id: "acme-l0001", from_ref: `entity/${other}`, to_ref: `entity/${f.person}`, type: "same_as", origin: "proposed", confidence: 0.9, reason: "gleich", valid_from: AT, valid_to: AT, created_at: AT, created_by: "service:1", follows_proposal: 0 });
    insert(f.db, "review", { seq: 1, id: "acme-r0001", target: "link/acme-l0001", verdict: "confirm", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT, reason: null, new_version: null, via: "single" });
    expect(confirmedSameAs(f.db, f.person)).toEqual([]);
  });

  it("raises sealed-subject for a same_as link with a sealed subject as an end", async () => {
    const f = scope();
    await pinned(f.db, strictSet(1));
    const other = seedEntity(f.db, { name: "E. Beispiel", type: "person", status: "active" });
    const facts = { from: `entity/${other}`, to: `entity/${f.person}`, type: "same_as", confidence: 0.9, reason: "gleiche Person", evidence: null };
    expect(classifyLink(f.db, facts).exceptions).not.toContain("sealed-subject");
    await seal(f.db, input(f.person));
    expect(classifyLink(f.db, facts).exceptions).toEqual(expect.arrayContaining(["duplicate", "sealed-subject"]));
  });

  it("follows a merge only through a same_as link a person confirmed, never through a copy", () => {
    const f = scope();
    const other = seedEntity(f.db, { name: "E. Beispiel", type: "person", status: "active" });
    const link = (seq: number): unknown =>
      insert(f.db, "link", { seq, id: `acme-l${String(seq).padStart(4, "0")}`, from_ref: `entity/${other}`, to_ref: `entity/${f.person}`, type: "same_as", origin: "proposed", confidence: 0.9, reason: "gleich", valid_from: AT, created_at: AT, created_by: "service:1", follows_proposal: 0 });
    const reviewed = (seq: number, via: string): unknown =>
      insert(f.db, "review", { seq, id: `acme-r${String(seq).padStart(4, "0")}`, target: `link/acme-l${String(seq).padStart(4, "0")}`, verdict: "confirm", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT, reason: null, new_version: null, via });
    link(1);
    reviewed(1, "copy");
    expect(confirmedSameAs(f.db, f.person)).toEqual([]);
    insert(f.db, "link", { seq: 2, id: "acme-l0002", from_ref: `entity/${f.person}`, to_ref: `entity/${other}`, type: "same_as", origin: "proposed", confidence: 0.9, reason: "gleich", valid_from: AT, created_at: AT, created_by: "service:1", follows_proposal: 0 });
    reviewed(2, "single");
    expect(confirmedSameAs(f.db, f.person)).toEqual([`entity/${other}`]);
  });
});

describe("the subject rows on the seal path and their reads", () => {
  it("refuses an archived subject at prepare and one redacted between prepare and commit", async () => {
    const f = scope();
    await pinned(f.db, strictSet(1));
    const gone = seedEntity(f.db, { name: "Max Archiv", type: "person", status: "active" });
    const archived = archiveEntity(f.db, gone, { version: loadEntity(f.db, gone)?.version ?? 0, reason: "erledigt", cascade: false }, context(f));
    expect(archived).toMatchObject({ ok: true });
    expect(await seal(f.db, input(f.person, { subject: { type: "entity", ref: `entity/${gone}` } }))).toBe("sealed-subject-archived");
    const prepared = await prepareSeal(f.db, SEAL, input(f.person), deps);
    if (!prepared.ok) throw new Error(prepared.code);
    insert(f.db, "redaction", { seq: 1, id: "acme-t0001", target: `entity/${f.person}`, category: "other", decided_by: "person:1", decided_by_identity: "anna@example.org", redacted_at: AT });
    expect(f.db.transaction(() => commitSeal(f.db, SEAL, prepared.prepared, NOW))()).toEqual({ ok: false, code: "redacted" });
    expect(f.db.prepare("SELECT count(*) AS n FROM sealed_entry").get()).toEqual({ n: 0 });
  });

  it("labelConfirmed holds exactly while the row's label is the entity's confirmed name", async () => {
    const f = scope();
    await pinned(f.db, strictSet(1));
    await seal(f.db, input(f.person));
    const row = (): SubjectRow => {
      const current = currentSubject(f.db, "acme-s0001", 1);
      if (current === undefined) throw new Error("no row");
      return current;
    };
    expect(labelConfirmed(f.db, row())).toBe(false);
    confirmSingle(f, f.person);
    expect(labelConfirmed(f.db, row())).toBe(true);
    updateEntity(f.deps, { id: f.person, name: "Erika Muster", reason: "neuer Name" });
    confirmSingle(f, f.person);
    expect(labelConfirmed(f.db, { ...row(), seq: 1, label: "Erika Beispiel" })).toBe(false);
    expect(labelConfirmed(f.db, row())).toBe(true);
    expect(labelConfirmed(f.db, { entryId: "acme-s0002", n: 1, seq: 1, type: "external", ref: "crm:k-1", label: null })).toBe(false);
  });

  it("nameGivenBy names the earliest version since the entity has its current name", () => {
    const f = scope();
    const version = (n: number): unknown =>
      f.db.prepare("SELECT changed_by AS changedBy, changed_at AS changedAt FROM entity_version WHERE id = ? AND version = ?").get(f.person, n);
    expect(nameGivenBy(f.db, f.person)).toEqual(version(1));
    updateEntity(f.deps, { id: f.person, name: "Erika Muster", reason: "neuer Name" });
    const renamed = loadEntity(f.db, f.person)?.version ?? 0;
    updateEntity(f.deps, { id: f.person, aliases_add: ["E. Muster"], reason: "Kurzform" });
    expect(loadEntity(f.db, f.person)?.version).toBe(renamed + 1);
    expect(nameGivenBy(f.db, f.person)).toEqual(version(renamed));
    expect(nameGivenBy(f.db, "acme-e9999")).toBeUndefined();
  });

  it("refuses when a strict epoch pinned between prepare and commit floors the kind", async () => {
    const f = scope();
    const chain = await chainKeys();
    await pinEpoch(f.db, chain, supportStrictSet(chain, 1));
    await pinEpoch(f.db, chain, standardSet(chain, 1, 1));
    const prepared = await prepareSeal(f.db, SEAL, input(f.person, { kind: "id-card-no" }), deps);
    if (!prepared.ok) throw new Error(prepared.code);
    expect(prepared.prepared.tier).toBe("standard");
    await pinEpoch(f.db, chain, supportStrictSet(chain, 2, { "id-card-no": "strict" }));
    expect(f.db.transaction(() => commitSeal(f.db, SEAL, prepared.prepared, NOW))()).toEqual({ ok: false, code: "sealed-kind-floor" });
    expect(f.db.prepare("SELECT count(*) AS n FROM sealed_entry").get()).toEqual({ n: 0 });
  });
});

describe("a scope removed from sealed.scopes", () => {
  it("is found read only when its file holds sealed rows", async () => {
    const f = scope();
    const file = (): string => f.stores.scopes.path("acme");
    expect(holdsSealedRows(f.db)).toBe(false);
    expect(removedSealedScopes(["acme"], undefined, file)).toEqual([]);
    await pinned(f.db, strictSet(1));
    expect(removedSealedScopes(["acme"], CONFIG, file)).toEqual([]);
    expect(removedSealedScopes(["acme"], undefined, file)).toEqual(["acme"]);
    expect(removedSealedScopes(["acme", "gamma"], { ...CONFIG, scopes: {} }, (name) => f.stores.scopes.path(name))).toEqual(["acme"]);
  });
});

describe("migration 0044", () => {
  it("refuses a blob whose epoch the chain does not hold", () => {
    const f = scope();
    insert(f.db, "sealed_entry", { id: "acme-s0001", seq: 1, kind: "tax-id", form: "value", origin: "person", created_at: AT, created_by: "person:1" });
    insert(f.db, "sealed_version", { entry_id: "acme-s0001", n: 1, size_bucket: 256, created_at: AT, created_by: "person:1" });
    const blob = Buffer.concat([Buffer.from("age-encryption.org/v1\n", "utf8"), Buffer.from("erfunden")]);
    expect(() => f.db.prepare("INSERT INTO sealed_blob (entry_id, n, gen, tier, epoch, blob, blob_sha256) VALUES (@entry_id, @n, @gen, @tier, @epoch, @blob, @blob_sha256)").run({ entry_id: "acme-s0001", n: 1, gen: 1, tier: "strict", epoch: 1, blob, blob_sha256: "a".repeat(64) })).toThrow(/sealed-epoch-unknown/);
  });
});
