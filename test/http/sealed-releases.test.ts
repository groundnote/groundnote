import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Grant, Right } from "../../src/db/ops-store.js";
import { canonicalJson, epochSha256 } from "../../src/sealed/chain.js";
import { channelOf } from "../../src/http/app.js";
import { HOST_CAP, readRelease, releaseOfGrant, submitOutcome, type ReleaseContext } from "../../src/sealed/releases.js";
import { verifySshSignature } from "../../src/sealed/ssh-signature.js";
import { seedEntity } from "../graph/support.js";
import { holderId, KEYGEN, recipientEntry, signStatement, sshKey, sshSign, tagRecipient, type SshTestKey } from "../helpers/sealed-keys.js";
import { insert, NOW } from "../support/db.js";
import { ageBlob, FINGERPRINT, sealedInsert, sha256, SIGNATURE } from "../support/sealed.js";
import { chainKeys, pinEpoch, standardSet, strictSet, type ChainKeys } from "../support/sealed-chain.js";
import { accessApp, AUD, body, type AppFixture } from "./fixture.js";
import { CallerStore } from "../../src/sealed/caller-store.js";
import { EMPTY_HEAD, testJournals } from "../support/journals.js";

// The release routes of the host (architecture.md §16.10, §16.17 4g-2). Names, grants, holders and values are invented.

const ANNA = "anna@example.org";
const BERTA = "berta@example.org";
const VALUE = "ERFUNDEN-TESTWERT-4420";
const NOTE = "Erfundene Notiz zur Freigabe";
const SINK = "endpoint:tax-office";
const DAY = 24 * 60 * 60 * 1000;
const SEALED = {
  scopes: { acme: { tier: "standard" }, beta: { tier: "standard" } },
  kinds: { "note-id": { form: "value" }, "tax-id": { form: "value", min_tier: "strict" } },
  purposes: { "tax-filing": { basis: "art-6-1-c" } },
};

let keys: ChainKeys;
let holderKey: SshTestKey;
let holder: string;
beforeAll(async () => {
  holderKey = sshKey("ed25519");
  holder = holderId();
  keys = { ...(await chainKeys()), alwaysOn: recipientEntry("always-on", tagRecipient(), holderKey.publicKey, holder) };
});

interface Fixture extends AppFixture {
  entity: string;
  anna: Grant;
  /** `sealed-release` without `read`. */
  berta: Grant;
  clock: { now: Date };
}

const open: AppFixture[] = [];
afterEach(() => {
  for (const f of open.splice(0)) f.close();
});

interface Who {
  email?: string;
  aud?: string;
}

async function request(f: AppFixture & { clock?: { now: Date } }, method: string, path: string, payload?: unknown, who: Who = {}): Promise<Response> {
  // The token is dated by the test clock, which some tests move on.
  const moved = Math.floor(((f.clock?.now ?? NOW).getTime() - NOW.getTime()) / 1000);
  const jwt = await f.sign({ email: who.email ?? ANNA }, { aud: who.aud ?? AUD.api, issuedAtInS: moved, expiresInS: moved + 300 });
  const init: RequestInit = { method, headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json" } };
  if (payload !== undefined) init.body = typeof payload === "string" ? payload : JSON.stringify(payload);
  return f.app.request(path, init);
}

async function error(response: Response): Promise<[number, string]> {
  return [response.status, ((await body(response)) as { error: string }).error];
}

/** A test app with standard and strict chains pinned in `acme`, the standard one naming the invented always-on holder. */
async function app(options: { sealed?: unknown; scopes?: string[]; anna?: Right[] } = {}): Promise<Fixture> {
  const clock = { now: NOW };
  const scopes = options.scopes ?? ["acme", "beta"];
  const sealed = options.sealed === null ? undefined : { ...SEALED, release: { auto_wait_s: 0 }, ...(options.sealed as object | undefined) };
  const config = { instance: "inst-a", scopes: scopes.map((name) => ({ name, providers_allowed: [] })), ...(sealed === undefined ? {} : { sealed }) };
  const f = await accessApp(scopes, { now: () => clock.now, config });
  open.push(f);
  const anna = f.person(ANNA, scopes, options.anna ?? ["read", "sealed-write", "sealed-release", "decide"]);
  const berta = f.person(BERTA, scopes, ["sealed-release"]);
  const db = f.stores.scopes.open("acme");
  const entity = seedEntity(db, { name: "Erika Beispiel", type: "person", status: "active" });
  // A person's single confirmation of the name (16.4), which a release outside `display` needs beside the signer's.
  insert(db, "review", {
    seq: 1, id: "acme-r0001", target: `entity/${entity}@2`, verdict: "confirm", via: "single",
    decided_by: "person:1", decided_by_identity: ANNA, decided_at: "2026-11-01T11:00:00Z", reason: null, new_version: null,
  });
  if (sealed !== undefined) {
    await pinEpoch(db, keys, strictSet(keys, 1, { "tax-id": "strict" }));
    await pinEpoch(db, keys, standardSet(keys, 1, 1));
  }
  return Object.assign(f, { entity, anna, berta, clock });
}

/** Seals one value of `kind` through `POST /v1/sealed`; returns its sid. */
async function seal(f: Fixture, kind = "note-id"): Promise<string> {
  const created = await request(f, "POST", "/v1/sealed", { scope: "acme", kind, subject: { type: "entity", ref: `entity/${f.entity}` }, value: VALUE });
  expect(created.status).toBe(201);
  return /\/(s\d+)@/.exec(((await body(created)) as { ref: string }).ref)?.[1] ?? "";
}

/** A signer's confirmation of the version's current blob as a fixture row: PR 4 has no writer of `sealed_event` (R8). */
function confirm(f: Fixture, sid: string, n: number, label = "Erika Beispiel"): void {
  const db = f.stores.scopes.open("acme");
  const entryId = `acme-${sid}`;
  const { blob_sha256: hash } = db.prepare("SELECT blob_sha256 FROM sealed_blob WHERE entry_id = ? AND n = ? ORDER BY gen DESC LIMIT 1").get(entryId, n) as { blob_sha256: string };
  const at = `2026-11-01T12:0${String(n)}:00Z`;
  const statement = { v: 1, instance: "inst-a", scope: "acme", sid, n, blob_sha256: hash, subject: { type: "entity", ref: `entity/${f.entity}` }, subject_label: label, at };
  insert(db, "sealed_event", { entry_id: entryId, n, blob_sha256: hash, kind: "confirm", at, by: `SHA256:${"E".repeat(43)}`, statement: canonicalJson(statement), signature: SIGNATURE, reason_code: null });
}

/** A further version of the entry with its own standard blob and the same subject. */
function newVersion(f: Fixture, sid: string, n: number): void {
  const db = f.stores.scopes.open("acme");
  const entryId = `acme-${sid}`;
  const content = ageBlob(`erfundener Wert ${String(n)}`);
  insert(db, "sealed_version", { entry_id: entryId, n, valid_until: null, document_date: null, media_type: null, size_bucket: 256, created_at: "2026-11-01T13:00:00Z", created_by: "service:7" });
  insert(db, "sealed_version_subject", { entry_id: entryId, n, seq: 1, subject_type: "entity", subject_ref: `entity/${f.entity}`, subject_label: "Erika Beispiel", by: "service:7", at: "2026-11-01T13:00:00Z" });
  sealedInsert(db, "sealed_blob", { entry_id: entryId, n, gen: 1, tier: "standard", epoch: 1, blob: content, blob_sha256: sha256(content) });
}

interface OpOptions {
  ref?: string;
  requesters?: string[];
  sinks?: string[];
  max_releases?: number;
  scope?: string;
  signed?: boolean;
}

/** Drafts and, unless `signed: false`, signs an operation with the strict chain's online signer. */
async function operation(f: Fixture, sid: string, options: OpOptions = {}): Promise<string> {
  const scope = options.scope ?? "acme";
  const draft = {
    scope, purpose: { code: "tax-filing", note: NOTE }, refs: [{ ref: options.ref ?? `groundnote:sealed/acme/${sid}@1` }], requesters: options.requesters ?? [f.anna.id, f.berta.id],
    sinks: options.sinks ?? [SINK, "display", "caller", "restore"], max_releases: options.max_releases ?? 50, not_after: new Date(NOW.getTime() + DAY).toISOString(),
  };
  const drafted = await request(f, "POST", "/v1/sealed/operations", draft);
  expect(drafted.status).toBe(201);
  const { op } = (await body(drafted)) as { op: string };
  if (options.signed === false) return op;
  const read = await request(f, "GET", `/v1/sealed/operations/${op}?scope=${scope}`);
  const text = ((await body(read)) as { statement: string }).statement;
  const signed = await request(f, "POST", `/v1/sealed/operations/${op}/signature?scope=${scope}`, { signature: sshSign(keys.online, "groundnote-sealed-op", Buffer.from(text, "utf8")) });
  expect(signed.status).toBe(200);
  return op;
}

function release(f: Fixture, sid: string, payload: unknown, who: Who = {}): Promise<Response> {
  return request(f, "POST", `/v1/sealed/acme/${sid}/releases`, payload, who);
}

/** The answer to Anna (with `read`) and to Berta (without). */
async function both(f: Fixture, sid: string, payload: unknown): Promise<[[number, string], [number, string]]> {
  return [await error(await release(f, sid, payload)), await error(await release(f, sid, payload, { email: BERTA }))];
}

function rows(f: Fixture): number {
  return (f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM sealed_release").get() as { n: number }).n;
}

/** A ready fixture: one standard value, confirmed by a signer, under a signed operation naming both grants and every sink. */
async function ready(options: OpOptions & { sealed?: unknown } = {}): Promise<Fixture & { sid: string; op: string }> {
  const f = await app({ sealed: options.sealed });
  const sid = await seal(f);
  confirm(f, sid, 1);
  const op = await operation(f, sid, options);
  return Object.assign(f, { sid, op });
}

const CTX: ReleaseContext = { instance: "inst-a", scope: "acme", keygen: KEYGEN, verify: verifySshSignature, handedTo: () => undefined, callers: new CallerStore(30_000), journals: testJournals() };

/** The always-on holder's signed outcome for a stored request, through the writer of 4g-1. */
async function outcome(f: Fixture, id: string, change: Record<string, unknown> = {}): Promise<void> {
  const db = f.stores.scopes.open("acme");
  const stored = readRelease(db, id);
  if (stored === undefined) throw new Error("no such release");
  const statement = {
    v: 1, instance: "inst-a", scope: "acme", holder, release_id: id, op: stored.op, ref: `groundnote:sealed/${stored.entryId.replace("acme-", "acme/")}@${String(stored.n)}`,
    blob_sha256: stored.blobSha256, outcome: "released", reason: null, sink: stored.sink, decided_at: NOW.toISOString(), state_id: "5".repeat(32), ...EMPTY_HEAD, ...change,
  };
  expect(await submitOutcome(db, CTX, holder, signStatement(holderKey, "groundnote-sealed-outcome", statement), f.clock.now)).toEqual({ ok: true, stored: true });
}

describe("POST /v1/sealed/:scope/:sid/releases", () => {
  it("answers sealed-off without the block and sealed-scope-off outside sealed.scopes, after the grant's scope", async () => {
    const off = await app({ sealed: null });
    expect(await error(await release(off, "s0001", { operation: "op-aaaaaaaaaaaa", sink: SINK }))).toEqual([409, "sealed-off"]);
    expect(await error(await request(off, "GET", "/v1/sealed/releases/rel-aaaaaaaaaaaa?scope=acme"))).toEqual([409, "sealed-off"]);
    expect(await error(await request(off, "GET", `/v1/sealed/releases?scope=acme&from=${NOW.toISOString()}&to=${NOW.toISOString()}`, undefined, { aud: AUD.approval }))).toEqual([409, "sealed-off"]);
    const f = await app({ sealed: { scopes: { acme: { tier: "standard" } } } });
    const beta = { operation: "op-aaaaaaaaaaaa", sink: SINK };
    expect(await error(await request(f, "POST", "/v1/sealed/beta/s0001/releases", beta))).toEqual([409, "sealed-scope-off"]);
    expect(await error(await request(f, "POST", "/v1/sealed/gamma/s0001/releases", beta))).toEqual([403, "scope-not-allowed"]);
    expect(await error(await request(f, "GET", "/v1/sealed/releases/rel-aaaaaaaaaaaa?scope=beta"))).toEqual([409, "sealed-scope-off"]);
    const from = new Date(NOW.getTime() - DAY).toISOString();
    expect(await error(await request(f, "GET", `/v1/sealed/releases?scope=beta&from=${from}&to=${NOW.toISOString()}`, undefined, { aud: AUD.approval }))).toEqual([409, "sealed-scope-off"]);
  });

  it("checks the right before the path, a byte of the body and the scope: 403, never 400 or 413", async () => {
    const f = await app();
    f.person("carla@example.org", ["acme"], ["read", "sealed-write"]);
    const carla = { email: "carla@example.org" };
    expect(await error(await request(f, "POST", "/v1/sealed/NOT A SCOPE/x/releases", "{not json", carla))).toEqual([403, "channel-not-allowed"]);
    expect(await error(await request(f, "POST", "/v1/sealed/acme/s0001/releases", { operation: "x".repeat(300 * 1024) }, carla))).toEqual([403, "channel-not-allowed"]);
    expect(await error(await request(f, "GET", "/v1/sealed/releases/nonsense?scope=", undefined, carla))).toEqual([403, "channel-not-allowed"]);
    expect(await error(await release(f, "s0001", "{not json"))).toEqual([400, "validation-failed"]);
    expect(await error(await release(f, "s0001", { operation: "op-aaaaaaaaaaaa", sink: "nowhere" }))).toEqual([400, "validation-failed"]);
    expect(await error(await release(f, "s0001", { operation: "x".repeat(300 * 1024), sink: SINK }))).toEqual([413, "payload-too-large"]);
  });

  it("answers operation-required for a missing, an unknown and another scope's operation, alike with and without read", async () => {
    const f = await ready();
    for (const operation of [undefined, "op-aaaaaaaaaaaa"]) {
      expect(await both(f, f.sid, { operation, sink: SINK })).toEqual([[403, "operation-required"], [403, "operation-required"]]);
    }
    // acme's signed operation asked in beta: beta's file holds only its own operations (a1).
    expect(await error(await request(f, "POST", `/v1/sealed/beta/${f.sid}/releases`, { operation: f.op, sink: SINK }))).toEqual([403, "operation-required"]);
  });

  it("answers the operation codes in order: unsigned, expired, revoked, exhausted, before ref, requester and sink", async () => {
    const f = await ready();
    const wrong = { sink: "endpoint:elsewhere" };
    const unsigned = await operation(f, f.sid, { signed: false, requesters: ["service:9"] });
    expect(await both(f, "s9999", { operation: unsigned, ...wrong })).toEqual([[403, "operation-unsigned"], [403, "operation-unsigned"]]);
    const exhausted = await operation(f, f.sid, { max_releases: 1 });
    expect((await release(f, f.sid, { operation: exhausted, sink: SINK })).status).toBe(202);
    expect(await both(f, "s9999", { operation: exhausted, ...wrong })).toEqual([[403, "operation-exhausted"], [403, "operation-exhausted"]]);
    const revoked = await operation(f, f.sid, { max_releases: 1 });
    const statement = canonicalJson({ v: 1, instance: "inst-a", scope: "acme", action: "revoke-op", target: revoked, at: NOW.toISOString() });
    const revoke = await request(f, "POST", `/v1/sealed/operations/${revoked}/revoke?scope=acme`, { statement, signature: sshSign(keys.online, "groundnote-sealed-revoke", Buffer.from(statement, "utf8")) });
    expect(revoke.status).toBe(200);
    expect((await release(f, f.sid, { operation: revoked, sink: SINK })).status).toBe(403);
    expect(await both(f, "s9999", { operation: revoked, ...wrong })).toEqual([[403, "operation-revoked"], [403, "operation-revoked"]]);
    f.clock.now = new Date(NOW.getTime() + DAY);
    expect(await both(f, "s9999", { operation: revoked, ...wrong })).toEqual([[403, "operation-expired"], [403, "operation-expired"]]);
    expect(await both(f, f.sid, { operation: f.op, sink: SINK })).toEqual([[403, "operation-expired"], [403, "operation-expired"]]);
  });

  it("answers ref, requester and sink in order, each alike with and without read", async () => {
    const f = await ready({ requesters: ["service:9"], sinks: [SINK] });
    expect(await both(f, "s9999", { operation: f.op, sink: "display" })).toEqual([[403, "ref-not-in-operation"], [403, "ref-not-in-operation"]]);
    expect(await both(f, f.sid, { operation: f.op, sink: "display" })).toEqual([[403, "requester-not-in-operation"], [403, "requester-not-in-operation"]]);
    const listed = await operation(f, f.sid, { sinks: [SINK] });
    expect(await both(f, f.sid, { operation: listed, sink: "display" })).toEqual([[403, "sink-not-in-operation"], [403, "sink-not-in-operation"]]);
    expect(rows(f)).toBe(0);
  });

  it("S4: a signed @n admits only that n, an unversioned ref only the last signer-confirmed version", async () => {
    const f = await ready();
    newVersion(f, f.sid, 2);
    confirm(f, f.sid, 2);
    // Signed @1: the version asked decides, never the newest; without a version the last signer-confirmed (2) is asked.
    expect(await error(await release(f, f.sid, { operation: f.op, sink: SINK, version: 2 }))).toEqual([403, "ref-not-in-operation"]);
    expect(await error(await release(f, f.sid, { operation: f.op, sink: SINK }))).toEqual([403, "ref-not-in-operation"]);
    expect((await release(f, f.sid, { operation: f.op, sink: SINK, version: 1 })).status).toBe(202);
    // Unversioned: only the last signer-confirmed version (a2), with or without naming it.
    const unversioned = await operation(f, f.sid, { ref: `groundnote:sealed/acme/${f.sid}` });
    expect(await error(await release(f, f.sid, { operation: unversioned, sink: SINK, version: 1 }))).toEqual([403, "ref-not-in-operation"]);
    expect((await release(f, f.sid, { operation: unversioned, sink: SINK, version: 2 })).status).toBe(202);
    expect((await release(f, f.sid, { operation: unversioned, sink: SINK })).status).toBe(202);
    const stored = f.stores.scopes.open("acme").prepare("SELECT ref, n FROM sealed_release ORDER BY n, ref").all();
    expect(stored).toEqual([
      { ref: `groundnote:sealed/acme/${f.sid}@1`, n: 1 },
      { ref: `groundnote:sealed/acme/${f.sid}`, n: 2 },
      { ref: `groundnote:sealed/acme/${f.sid}@2`, n: 2 },
    ]);
  });

  it("R9: the stored ref reads back as asked after a newer version is confirmed, and the status still answers", async () => {
    const f = await ready({ ref: "groundnote:sealed/acme/s0001" });
    const answer = await release(f, f.sid, { operation: f.op, sink: SINK });
    expect(answer.status).toBe(202);
    const { release_id: id } = (await body(answer)) as { release_id: string };
    newVersion(f, f.sid, 2);
    confirm(f, f.sid, 2);
    expect(releaseOfGrant(f.stores.scopes.open("acme"), id, f.anna.id)).toMatchObject({ ref: `groundnote:sealed/acme/${f.sid}`, entryId: `acme-${f.sid}`, n: 1 });
    expect((await request(f, "GET", `/v1/sealed/releases/${id}?scope=acme`)).status).toBe(202);
  });

  it("host cap: 20 requests of a grant in 24 hours pass, the 21st is release-denied cap; another grant still passes", async () => {
    const f = await ready();
    for (let i = 0; i < HOST_CAP; i++) expect((await release(f, f.sid, { operation: f.op, sink: SINK })).status, String(i)).toBe(202);
    const refused = await release(f, f.sid, { operation: f.op, sink: SINK });
    expect(refused.status).toBe(403);
    expect(await body(refused)).toEqual({ error: "release-denied", reason: "cap" });
    expect((await release(f, f.sid, { operation: f.op, sink: SINK }, { email: BERTA })).status).toBe(202);
    f.clock.now = new Date(NOW.getTime() + DAY - 1000);
    const later = await operation(f, f.sid);
    expect((await release(f, f.sid, { operation: later, sink: SINK })).status).toBe(403);
  });

  it("answers the entry codes in order with read, and release-denied without", async () => {
    const f = await ready();
    const pending = await seal(f);
    const op = await operation(f, pending);
    expect(await both(f, pending, { operation: op, sink: SINK, version: 1 })).toEqual([[409, "sealed-pending"], [403, "release-denied"]]);
    expect(await both(f, pending, { operation: op, sink: "display", version: 1 })).toEqual([[503, "holder-unavailable"], [503, "holder-unavailable"]]);
    confirm(f, pending, 1, "Erika Muster");
    expect(await both(f, pending, { operation: op, sink: SINK, version: 1 })).toEqual([[409, "sealed-unconfirmed"], [403, "release-denied"]]);
    insert(f.stores.scopes.open("acme"), "entity_version", {
      id: f.entity, type: "person", name: "Erika Beispiel", aliases: "[]", parent_id: null, valid_from: "2026-11-01", valid_to: "2026-11-02", evidence: null,
      changed_at: "2026-11-02T11:00:00Z", reason: "archived by a person", version: 3, status: "archived", change: "archive", channel: "approval", changed_by: "person:1",
    });
    expect(await both(f, f.sid, { operation: f.op, sink: SINK })).toEqual([[409, "sealed-subject-archived"], [403, "release-denied"]]);
    expect(await body(await release(f, f.sid, { operation: f.op, sink: SINK }, { email: BERTA }))).toEqual({ error: "release-denied" });
    expect(rows(f)).toBe(0);
  });

  it("4g-1 conditions: a locked entry is 423 sealed-locked, a blob of a voided epoch 409 sealed-epoch-voided; release-denied without read", async () => {
    const f = await ready();
    const db = f.stores.scopes.open("acme");
    const at = "2026-11-02T10:00:00Z";
    const lock = (kind: "lock" | "unlock", time: string): void => {
      const statement = canonicalJson({ v: 1, instance: "inst-a", scope: "acme", action: kind, target: f.sid, at: time });
      sealedInsert(db, "sealed_event", { entry_id: `acme-${f.sid}`, n: null, blob_sha256: null, kind, at: time, by: FINGERPRINT, statement, signature: SIGNATURE, reason_code: null });
    };
    lock("lock", at);
    expect(await both(f, f.sid, { operation: f.op, sink: SINK })).toEqual([[423, "sealed-locked"], [403, "release-denied"]]);
    lock("unlock", "2026-11-02T11:00:00Z");
    expect((await release(f, f.sid, { operation: f.op, sink: SINK })).status).toBe(202);
    const one = (db.prepare("SELECT statement FROM sealed_recipient_set WHERE tier = 'standard' AND epoch = 1").get() as { statement: string }).statement;
    const rebase = { ...standardSet(keys, 2, 1), created_at: "2026-11-10T10:00:02Z", supersedes: { base: 0, base_sha256: null, voided: [epochSha256(one)] } };
    sealedInsert(db, "sealed_recipient_set", { tier: "standard", epoch: 2, statement: canonicalJson(rebase), signature: SIGNATURE, signer_fingerprint: FINGERPRINT, received_at: "2026-11-10T10:00:03Z" });
    expect(await both(f, f.sid, { operation: f.op, sink: SINK })).toEqual([[409, "sealed-epoch-voided"], [403, "release-denied"]]);
    expect(rows(f)).toBe(1);
  });

  it("503 holder-unavailable for display and restore, and for a strict blob after the entry state, before any row", async () => {
    const f = await ready();
    for (const sink of ["display", "restore"]) {
      expect(await both(f, f.sid, { operation: f.op, sink }), sink).toEqual([[503, "holder-unavailable"], [503, "holder-unavailable"]]);
    }
    const strict = await seal(f, "tax-id");
    confirm(f, strict, 1);
    const op = await operation(f, strict);
    expect(await both(f, strict, { operation: op, sink: SINK, version: 1 })).toEqual([[503, "holder-unavailable"], [503, "holder-unavailable"]]);
    // Without a version the last signer confirmation chose it, so the answer is entry-level (S1, round 2).
    expect(await both(f, strict, { operation: op, sink: SINK })).toEqual([[503, "holder-unavailable"], [403, "release-denied"]]);
    expect(rows(f)).toBe(0);
  });

  it("S1: a ref refusal that rests on the last signer confirmation is release-denied without read, for a missing version and an unversioned ref", async () => {
    const f = await ready();
    // A missing version asks the last signer-confirmed one; an entry without one would answer otherwise than one with.
    const pending = await seal(f);
    const op = await operation(f, pending);
    expect(await both(f, pending, { operation: op, sink: SINK })).toEqual([[403, "ref-not-in-operation"], [403, "release-denied"]]);
    expect(await both(f, pending, { operation: op, sink: SINK, version: 1 })).toEqual([[409, "sealed-pending"], [403, "release-denied"]]);
    // An unversioned signed ref admits only the last signer-confirmed version: probing `version` must not find it.
    newVersion(f, f.sid, 2);
    confirm(f, f.sid, 2);
    const unversioned = await operation(f, f.sid, { ref: `groundnote:sealed/acme/${f.sid}` });
    for (const version of [1, 9]) {
      expect(await both(f, f.sid, { operation: unversioned, sink: SINK, version }), String(version)).toEqual([[403, "ref-not-in-operation"], [403, "release-denied"]]);
    }
    expect(await body(await release(f, f.sid, { operation: unversioned, sink: SINK, version: 1 }, { email: BERTA }))).toEqual({ error: "release-denied" });
    // A signed @1 against version 2 rests on the signed bytes alone and stays visible.
    expect(await both(f, f.sid, { operation: f.op, sink: SINK, version: 2 })).toEqual([[403, "ref-not-in-operation"], [403, "ref-not-in-operation"]]);
  });

  it("S1 round 2: without read, the right and a wrong version of an unversioned ref answer byte-equal for a foreign sink, display, a non-requester and an epoch without always-on holder", async () => {
    const f = await ready();
    newVersion(f, f.sid, 2);
    confirm(f, f.sid, 2);
    const unversioned = await operation(f, f.sid, { ref: `groundnote:sealed/acme/${f.sid}`, sinks: [SINK, "display"] });
    const stranger = await operation(f, f.sid, { ref: `groundnote:sealed/acme/${f.sid}`, requesters: [f.anna.id] });
    const strict = await seal(f, "tax-id");
    confirm(f, strict, 1);
    const strictOp = await operation(f, strict, { ref: `groundnote:sealed/acme/${strict}` });
    const raw = async (sid: string, payload: unknown): Promise<string> => {
      const response = await release(f, sid, payload, { email: BERTA });
      return `${String(response.status)} ${await response.text()}`;
    };
    const cases: [string, string, (version: number) => unknown, number, number][] = [
      ["foreign sink", f.sid, (version) => ({ operation: unversioned, sink: "endpoint:elsewhere", version }), 2, 1],
      ["display", f.sid, (version) => ({ operation: unversioned, sink: "display", version }), 2, 1],
      ["non-requester", f.sid, (version) => ({ operation: stranger, sink: SINK, version }), 2, 1],
      ["epoch without always-on holder", strict, (version) => ({ operation: strictOp, sink: SINK, version }), 1, 2],
    ];
    for (const [name, sid, payload, right, wrong] of cases) {
      expect(await raw(sid, payload(right)), name).toBe(await raw(sid, payload(wrong)));
    }
    expect(rows(f)).toBe(0);
  });

  it("S2: a sink no holder serves answers 503 before the entry state, alike for a good, a pending and a locked entry", async () => {
    const f = await ready();
    const pending = await seal(f);
    const op = await operation(f, pending);
    const unserved = [[503, "holder-unavailable"], [503, "holder-unavailable"]];
    for (const sink of ["display", "restore"]) {
      expect(await both(f, f.sid, { operation: f.op, sink }), `good ${sink}`).toEqual(unserved);
      expect(await both(f, pending, { operation: op, sink, version: 1 }), `pending ${sink}`).toEqual(unserved);
    }
    const statement = canonicalJson({ v: 1, instance: "inst-a", scope: "acme", action: "lock", target: f.sid, at: "2026-11-02T10:00:00Z" });
    sealedInsert(f.stores.scopes.open("acme"), "sealed_event", { entry_id: `acme-${f.sid}`, n: null, blob_sha256: null, kind: "lock", at: "2026-11-02T10:00:00Z", by: FINGERPRINT, statement, signature: SIGNATURE, reason_code: null });
    expect(await both(f, f.sid, { operation: f.op, sink: "display" })).toEqual(unserved);
    expect(await both(f, f.sid, { operation: f.op, sink: SINK })).toEqual([[423, "sealed-locked"], [403, "release-denied"]]);
  });

  it("R1: of two neighbouring codes the earlier answers: unsigned before expired, revoked before exhausted", async () => {
    const f = await ready();
    const unsigned = await operation(f, f.sid, { signed: false });
    const exhausted = await operation(f, f.sid, { max_releases: 1 });
    expect((await release(f, f.sid, { operation: exhausted, sink: SINK })).status).toBe(202);
    const statement = canonicalJson({ v: 1, instance: "inst-a", scope: "acme", action: "revoke-op", target: exhausted, at: NOW.toISOString() });
    expect((await request(f, "POST", `/v1/sealed/operations/${exhausted}/revoke?scope=acme`, { statement, signature: sshSign(keys.online, "groundnote-sealed-revoke", Buffer.from(statement, "utf8")) })).status).toBe(200);
    expect(await both(f, f.sid, { operation: exhausted, sink: SINK })).toEqual([[403, "operation-revoked"], [403, "operation-revoked"]]);
    f.clock.now = new Date(NOW.getTime() + DAY);
    expect(await both(f, f.sid, { operation: unsigned, sink: SINK })).toEqual([[403, "operation-unsigned"], [403, "operation-unsigned"]]);
  });

  it("R1: the cap answers before the entry state and before a sink no holder serves, also without read", async () => {
    const f = await ready();
    const pending = await seal(f);
    const op = await operation(f, pending);
    for (let i = 0; i < HOST_CAP; i++) {
      expect((await release(f, f.sid, { operation: f.op, sink: SINK })).status).toBe(202);
      expect((await release(f, f.sid, { operation: f.op, sink: SINK }, { email: BERTA })).status).toBe(202);
    }
    const cap = { error: "release-denied", reason: "cap" };
    for (const [sid, payload] of [[pending, { operation: op, sink: SINK, version: 1 }], [f.sid, { operation: f.op, sink: "display" }]] as const) {
      expect(await body(await release(f, sid, payload))).toEqual(cap);
      expect(await body(await release(f, sid, payload, { email: BERTA }))).toEqual(cap);
    }
  });

  it("an outcome written through 4g-1 with the invented holder key gives 200; after max_releases operation-exhausted", async () => {
    const f = await ready({ max_releases: 2 });
    const first = await release(f, f.sid, { operation: f.op, sink: SINK });
    expect(first.status).toBe(202);
    const { release_id: id } = (await body(first)) as { release_id: string };
    await outcome(f, id);
    const status = await request(f, "GET", `/v1/sealed/releases/${id}?scope=acme`);
    expect(status.status).toBe(200);
    expect(await body(status)).toEqual({ release_id: id, sink: SINK, delivered: false });
    expect((await release(f, f.sid, { operation: f.op, sink: SINK }, { email: BERTA })).status).toBe(202);
    expect(await both(f, f.sid, { operation: f.op, sink: SINK })).toEqual([[403, "operation-exhausted"], [403, "operation-exhausted"]]);
    const read = await request(f, "GET", `/v1/sealed/operations/${f.op}?scope=acme`);
    expect(((await body(read)) as { remaining_releases: number }).remaining_releases).toBe(0);
  });

  it("waits up to auto_wait_s for the outcome and answers 200 when it comes meanwhile", async () => {
    const f = await ready({ sealed: { release: { auto_wait_s: 5 } } });
    const db = f.stores.scopes.open("acme");
    const pending = release(f, f.sid, { operation: f.op, sink: SINK });
    let id: string | undefined;
    for (let tries = 0; id === undefined && tries < 100; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      id = (db.prepare("SELECT id FROM sealed_release").get() as { id: string } | undefined)?.id;
    }
    await outcome(f, id ?? "", { outcome: "denied", reason: "user-denied" });
    const answer = await pending;
    expect(answer.status).toBe(403);
    expect(await body(answer)).toEqual({ error: "release-denied", reason: "user-denied" });
  });

  it("a POST without a free place to wait is stored and answers 202 at once; it counts against max_releases", async () => {
    const f = await ready({ sealed: { release: { auto_wait_s: 2 } }, max_releases: 5 });
    const posts = Array.from({ length: 4 }, () => release(f, f.sid, { operation: f.op, sink: SINK }));
    while (rows(f) < 4) await new Promise((resolve) => setTimeout(resolve, 20));
    const started = Date.now();
    const fifth = await release(f, f.sid, { operation: f.op, sink: SINK });
    expect(fifth.status).toBe(202);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(rows(f)).toBe(5);
    expect(await error(await request(f, "GET", `/v1/sealed/releases/${((await body(fifth)) as { release_id: string }).release_id}?scope=acme&wait=2`))).toEqual([429, "rate-limited"]);
    expect((await Promise.all(posts)).map((response) => response.status)).toEqual([202, 202, 202, 202]);
    expect(await both(f, f.sid, { operation: f.op, sink: SINK })).toEqual([[403, "operation-exhausted"], [403, "operation-exhausted"]]);
  });

  it("logs the outcome only: the access lines of request, status and audit hold neither ref, sink, operation nor body", async () => {
    const f = await ready();
    expect((await release(f, f.sid, { operation: f.op, sink: SINK })).status).toBe(202);
    expect((await release(f, f.sid, { operation: f.op, sink: "display" })).status).toBe(503);
    const id = ((await body(await release(f, f.sid, { operation: f.op, sink: SINK }))) as { release_id: string }).release_id;
    expect((await request(f, "GET", `/v1/sealed/releases/${id}?scope=acme`)).status).toBe(202);
    const audit = `/v1/sealed/releases?scope=acme&from=${new Date(NOW.getTime() - DAY).toISOString()}&to=${new Date(NOW.getTime() + DAY).toISOString()}`;
    expect((await request(f, "GET", audit, undefined, { aud: AUD.approval })).status).toBe(200);
    const RELEASE_LINES = "operation IN ('request_release', 'read_release', 'audit_releases')";
    const lines = f.stores.scopes.open("acme").prepare(`SELECT operation, outcome, refs FROM search_log WHERE ${RELEASE_LINES}`).all();
    expect(lines).toEqual(expect.arrayContaining([
      { operation: "request_release", outcome: 202, refs: "[]" }, { operation: "request_release", outcome: 503, refs: "[]" },
      { operation: "read_release", outcome: 202, refs: "[]" }, { operation: "audit_releases", outcome: 200, refs: "[]" },
    ]));
    expect(lines).toHaveLength(5);
    const text = JSON.stringify([f.logs, f.stores.scopes.open("acme").prepare(`SELECT * FROM search_log WHERE ${RELEASE_LINES}`).all()]);
    for (const secret of [`/${f.sid}`, "tax-office", f.op, VALUE, NOTE]) expect(text).not.toContain(secret);
  });

  it("invariant: a fresh instance with the block and no confirm rows releases nothing", async () => {
    const f = await app();
    const sid = await seal(f);
    const op = await operation(f, sid);
    expect(await both(f, sid, { operation: op, sink: SINK, version: 1 })).toEqual([[409, "sealed-pending"], [403, "release-denied"]]);
    for (const sink of ["display", "restore"]) {
      expect(await both(f, sid, { operation: op, sink, version: 1 }), sink).toEqual([[503, "holder-unavailable"], [503, "holder-unavailable"]]);
    }
    // `caller` is served since 4g-4, so it meets the entry state like an endpoint (lock 2 of the invariant).
    expect(await both(f, sid, { operation: op, sink: "caller", version: 1 })).toEqual([[409, "sealed-pending"], [403, "release-denied"]]);
    expect(await both(f, sid, { operation: op, sink: SINK })).toEqual([[403, "ref-not-in-operation"], [403, "release-denied"]]);
    expect(rows(f)).toBe(0);
  });
});

describe("GET /v1/sealed/releases/:rid", () => {
  it("answers 404 release-unknown alike for unknown, malformed, another grant's and another scope's, before any wait", async () => {
    const f = await ready();
    const { release_id: id } = (await body(await release(f, f.sid, { operation: f.op, sink: SINK }))) as { release_id: string };
    const started = Date.now();
    for (const [path, who] of [
      ["/v1/sealed/releases/rel-aaaaaaaaaaaa?scope=acme&wait=30", {}],
      ["/v1/sealed/releases/next-thing?scope=acme&wait=30", {}],
      [`/v1/sealed/releases/${id}?scope=acme&wait=30`, { email: BERTA }],
      [`/v1/sealed/releases/${id}?scope=beta&wait=30`, {}],
    ] as const) {
      expect(await (await request(f, "GET", path, undefined, who)).json(), path).toEqual({ error: "release-unknown" });
    }
    expect(Date.now() - started).toBeLessThan(5000);
    expect(await error(await request(f, "GET", `/v1/sealed/releases/${id}?scope=acme&wait=31`))).toEqual([400, "validation-failed"]);
  });

  it("marks a request expired 5 minutes after expires_at and answers 410 release-expired", async () => {
    const f = await ready();
    const { release_id: id, expires_at: expires } = (await body(await release(f, f.sid, { operation: f.op, sink: SINK }))) as { release_id: string; expires_at: string };
    expect(expires).toBe(new Date(NOW.getTime() + 5 * 60 * 1000).toISOString());
    f.clock.now = new Date(Date.parse(expires) + 5 * 60 * 1000 - 1);
    expect((await request(f, "GET", `/v1/sealed/releases/${id}?scope=acme`)).status).toBe(202);
    f.clock.now = new Date(Date.parse(expires) + 5 * 60 * 1000);
    expect(await error(await request(f, "GET", `/v1/sealed/releases/${id}?scope=acme`))).toEqual([410, "release-expired"]);
    expect(readRelease(f.stores.scopes.open("acme"), id)?.outcome?.outcome).toBe("expired");
  });

  it("lets at most 4 requests of a grant wait at once: the fifth is 429 rate-limited", async () => {
    const f = await ready();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(((await body(await release(f, f.sid, { operation: f.op, sink: SINK }))) as { release_id: string }).release_id);
    const waiting = ids.slice(0, 4).map((id) => request(f, "GET", `/v1/sealed/releases/${id}?scope=acme&wait=2`));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await error(await request(f, "GET", `/v1/sealed/releases/${ids[4] ?? ""}?scope=acme&wait=2`))).toEqual([429, "rate-limited"]);
    expect((await request(f, "GET", `/v1/sealed/releases/${ids[4] ?? ""}?scope=acme`)).status).toBe(202);
    expect((await Promise.all(waiting)).map((response) => response.status)).toEqual([202, 202, 202, 202]);
  });

  it("keeps GET /v1/sealed/releases/next for a scope named releases", async () => {
    const f = await app({ scopes: ["acme", "beta", "releases"], sealed: { scopes: { acme: { tier: "standard" }, releases: { tier: "standard" } } } });
    // The next route answers, never the status route: it needs `sealed-write`, which Berta lacks, and then opens the scope
    // `releases`, which the fixture's store does not configure. The status route would answer both with 400 (strict query).
    expect(await error(await request(f, "GET", "/v1/sealed/releases/next?kind=note-id", undefined, { email: BERTA }))).toEqual([403, "channel-not-allowed"]);
    expect(await error(await request(f, "GET", "/v1/sealed/releases/next?kind=note-id"))).toEqual([503, "scope-locked"]);
  });
});

describe("GET /v1/sealed/releases (audit)", () => {
  it("is the one sealed path on the approval channel; a release's status and request stay api", () => {
    expect(channelOf("/v1/sealed/releases")).toBe("approval");
    for (const path of ["/v1/sealed/releases/", "/v1/sealed/releases/rel-aaaaaaaaaaaa", "/v1/sealed/releases/next", "/v1/sealed/acme/s0001/releases"]) expect(channelOf(path), path).toBe("api");
  });

  it("lists a scope's requests only for decide on the approval channel; an api token and a person without decide are refused", async () => {
    const f = await ready();
    const { release_id: id } = (await body(await release(f, f.sid, { operation: f.op, sink: SINK }))) as { release_id: string };
    const path = `/v1/sealed/releases?scope=acme&from=${new Date(NOW.getTime() - DAY).toISOString()}&to=${new Date(NOW.getTime() + DAY).toISOString()}`;
    const audit = await request(f, "GET", path, undefined, { aud: AUD.approval });
    expect(audit.status).toBe(200);
    expect(((await body(audit)) as { releases: unknown[] }).releases).toEqual([
      expect.objectContaining({ release_id: id, op: f.op, ref: `groundnote:sealed/acme/${f.sid}`, version: 1, sink: SINK, requester: f.anna.id, outcome: null, report: null }),
    ]);
    expect((await request(f, "GET", path)).status).toBe(401);
    expect(await error(await request(f, "GET", path, undefined, { email: BERTA, aud: AUD.approval }))).toEqual([403, "channel-not-allowed"]);
    expect(await error(await request(f, "GET", path.replace("acme&", "acme&x=1&"), undefined, { aud: AUD.approval }))).toEqual([400, "validation-failed"]);
    expect(await error(await request(f, "GET", path.replace(/from=[^&]+/, `from=${new Date(NOW.getTime() + DAY).toISOString()}`), undefined, { aud: AUD.approval }))).toEqual([400, "validation-failed"]);
  });
});
