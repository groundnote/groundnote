import { createHash } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { encryptToRecipients } from "../../src/keys/age.js";
import { nextVerifyTask, verificationReport } from "../../src/sealed/attestations.js";
import { SealedDatesView } from "../../src/sealed/meta.js";
import { canonicalJson, encryptionRecipients, epochSha256 } from "../../src/sealed/chain.js";
import { sealingHead, submitEpoch, submitPinConfirm } from "../../src/sealed/chain-store.js";
import { SpawnBudget, VerifyTask } from "../../src/sealed/channel.js";
import { sealEnvelope, type EnvelopeContent } from "../../src/sealed/envelope.js";
import { sshFingerprint, verifySshSignature } from "../../src/sealed/ssh-signature.js";
import { prepareClientSeal } from "../../src/sealed/store.js";
import type { RecipientSet, SealedDates } from "../../src/sealed/statements.js";
import { sshKey, sshSign, type SshTestKey, signStatement } from "../helpers/sealed-keys.js";
import { NOW } from "../support/db.js";
import { ageBlob, blob as blobRow, entry, sealedInsert, sealedVersion } from "../support/sealed.js";
import { CHAIN_CTX, chainKeys, standardSet, strictSet, type ChainKeys } from "../support/sealed-chain.js";
import { accessApp, AUD, body, type AppFixture } from "./fixture.js";

// The signed days of a client seal on `POST /v1/sealed` (architecture.md §16.14 4e-1b): every host code, the spawn budget,
// the reread in `commitSeal`, the `verify` answer and the report doctor reads. Keys, names and days are invented.

const DATES = "groundnote-sealed-dates";
const ANNA = "anna@example.org";
const BERTA = "berta@example.org";
const AT = new Date(NOW.getTime() - 60_000).toISOString();
const SUBJECT = { type: "external", system: "crm", key: "k-1" } as const;
const SEALED = {
  scopes: { acme: { tier: "standard" }, beta: { tier: "standard" } },
  kinds: { "id-card": { form: "value", valid_until: true }, contract: { form: "document", min_tier: "strict" } },
};

let keys: ChainKeys;
let stranger: SshTestKey;
beforeAll(async () => {
  keys = await chainKeys();
  stranger = sshKey("ed25519");
});

const open: AppFixture[] = [];
afterEach(() => {
  for (const f of open.splice(0)) f.close();
});

const shaOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const setSha = (set: RecipientSet): string => epochSha256(canonicalJson(set));

/** Stores `set` in `scope`, signed by the online signer, and, unless `confirm` is false, its interactive holder's confirmation. */
async function pinIn(db: Db, scope: string, raw: RecipientSet, confirm = true): Promise<RecipientSet> {
  const set = { ...raw, scope } as RecipientSet;
  const ctx = { ...CHAIN_CTX, scope };
  const now = new Date("2026-11-10T10:01:00Z");
  expect((await submitEpoch({ db, ctx, scopeTier: "standard", signed: signStatement(keys.online, "groundnote-sealed-set", set), now })).ok).toBe(true);
  if (!confirm) return set;
  const pin = { v: 1, instance: "inst-a", scope, tier: set.tier, epoch: set.epoch, set_sha256: setSha(set), holder: keys.interactive.holder, at: "2026-11-10T10:00:00Z" };
  expect((await submitPinConfirm({ db, ctx, tier: set.tier, epoch: set.epoch, signed: signStatement(keys.interactiveKey, "groundnote-sealed-pin", pin), now })).ok).toBe(true);
  return set;
}

interface Gate {
  spawns: number;
  /** Runs after the signature check and before its answer: a rebase, or a place held. */
  after: (() => Promise<void>) | null;
}

interface Host {
  f: AppFixture;
  jwt: string;
  gate: Gate;
}

/** Strict epoch 1 and standard epoch 1 in both scopes; `strictUnder` 2 puts the standard epoch on strict epoch 2. */
async function host(options: { budget?: SpawnBudget; strictUnder?: 1 | 2 } = {}): Promise<Host> {
  const gate: Gate = { spawns: 0, after: null };
  const verify: typeof verifySshSignature = async (input) => {
    gate.spawns += 1;
    const verified = await verifySshSignature(input);
    if (gate.after !== null) await gate.after();
    return verified;
  };
  const f = await accessApp(["acme", "beta"], { config: { instance: "inst-a", sealed: SEALED }, sealedDates: { budget: options.budget ?? new SpawnBudget(), verify } });
  f.person(ANNA, ["acme", "beta"], ["read", "sealed-write"]);
  open.push(f);
  for (const scope of ["acme", "beta"]) {
    const db = f.stores.scopes.open(scope);
    await pinIn(db, scope, strictSet(keys, 1));
    if (options.strictUnder === 2) await pinIn(db, scope, strictSet(keys, 2));
    await pinIn(db, scope, standardSet(keys, 1, options.strictUnder ?? 1));
  }
  return { f, jwt: await f.sign({ email: ANNA }, { aud: AUD.api }), gate };
}

function scopeDb(h: Host, scope = "acme"): Db {
  return h.f.stores.scopes.open(scope);
}

async function clientBlob(h: Host, content: Partial<EnvelopeContent> = {}, scope = "acme"): Promise<Buffer> {
  // A document kind is floored to strict (16.3), a value kind here goes to the scope's standard chain.
  const head = sealingHead(scopeDb(h, scope))[content.form === "document" ? "strict" : "standard"];
  if (head === undefined) throw new Error("no sealing head");
  const common = { v: 1, scope, sid: "s0001", version: 1, kind: "id-card", subject: SUBJECT };
  const envelope = (content.form === "document" ? { ...common, ...content } : { ...common, form: "value", value: "ERFUNDEN-AUSWEIS-0815", ...content }) as EnvelopeContent;
  return Buffer.from(await encryptToRecipients(sealEnvelope(envelope), encryptionRecipients(head)));
}

function statementFor(blob: Buffer, change: Partial<SealedDates> = {}, scope = "acme"): SealedDates {
  return { v: 1, instance: "inst-a", scope, sid: "s0001", n: 1, blob_sha256: shaOf(blob), strict_epoch: 1, valid_until: "2027-01-31", document_date: null, at: AT, ...change };
}

/** The JSON body of a dated client seal; `statement` as signed text, signed by `key` unless `signature` is given. */
function request(blob: Buffer, options: { change?: Partial<SealedDates>; text?: string; key?: SshTestKey; signature?: string; scope?: string; fields?: Record<string, unknown> } = {}): Record<string, unknown> {
  const scope = options.scope ?? "acme";
  const text = options.text ?? canonicalJson(statementFor(blob, options.change, scope));
  const signature = options.signature ?? sshSign(options.key ?? keys.recovery, DATES, Buffer.from(text, "utf8"));
  return {
    scope, kind: "id-card", subject: SUBJECT, sid: "s0001", epoch: 1, form: "value", blob: blob.toString("base64"), valid_until: "2027-01-31",
    dates_statement: text, dates_signature: signature, ...options.fields,
  };
}

function without(payload: Record<string, unknown>, ...keys: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(payload).filter(([key]) => !keys.includes(key)));
}

function post(h: Host, payload: Record<string, unknown>, jwt = h.jwt): Promise<Response> {
  return Promise.resolve(h.f.app.request("/v1/sealed", { method: "POST", headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json" }, body: JSON.stringify(payload) }));
}

async function answer(response: Response): Promise<[number, unknown]> {
  return [response.status, (await body(response)).error];
}

function rows(h: Host, scope = "acme"): unknown {
  return scopeDb(h, scope).prepare("SELECT (SELECT count(*) FROM sealed_entry) AS entries, (SELECT count(*) FROM sealed_version_dates) AS dates").get();
}

describe("POST /v1/sealed with signed days (16.14 4e-1b)", () => {
  it("stores a dated client seal with its row in one spawn, and verify serves the statement verbatim", async () => {
    const h = await host();
    const blob = await clientBlob(h);
    const payload = request(blob);
    const response = await post(h, payload);
    expect(response.status).toBe(201);
    expect(h.gate.spawns).toBe(1);
    const row = scopeDb(h).prepare("SELECT entry_id, n, statement, signature, signer_fingerprint FROM sealed_version_dates").get();
    expect(row).toEqual({ entry_id: "acme-s0001", n: 1, statement: payload.dates_statement, signature: payload.dates_signature, signer_fingerprint: sshFingerprint(keys.recovery.publicKey) });
    const task = nextVerifyTask(scopeDb(h), "acme", keys.alwaysOn.holder)?.task;
    expect(VerifyTask.parse(task).dates).toEqual({ statement: payload.dates_statement, signature: payload.dates_signature });
  });

  it("seals an undated client blob without key, row or spawn, and verify answers dates null", async () => {
    const h = await host();
    const undated = without(request(await clientBlob(h)), "valid_until", "dates_statement", "dates_signature");
    expect((await post(h, undated)).status).toBe(201);
    expect([h.gate.spawns, rows(h)]).toEqual([0, { entries: 1, dates: 0 }]);
    expect(nextVerifyTask(scopeDb(h), "acme", keys.alwaysOn.holder)?.task.dates).toBeNull();
  });

  it("takes the statement beside a document blob in multipart", async () => {
    const h = await host();
    const blob = await clientBlob(h, { kind: "contract", form: "document", media_type: "application/pdf", content_b64: Buffer.from("erfundenes Dokument").toString("base64") });
    const text = canonicalJson(statementFor(blob, { valid_until: null, document_date: "2026-10-01" }));
    const form = new FormData();
    for (const [key, value] of Object.entries({ scope: "acme", kind: "contract", subject: JSON.stringify(SUBJECT), sid: "s0001", epoch: "1", form: "document", media_type: "application/pdf", document_date: "2026-10-01", dates_statement: text, dates_signature: sshSign(keys.recovery, DATES, Buffer.from(text)) })) form.append(key, value);
    form.append("blob", new Blob([blob], { type: "application/octet-stream" }), "blob.age");
    const response = await h.f.app.request("/v1/sealed", { method: "POST", headers: { "cf-access-jwt-assertion": h.jwt }, body: form });
    expect(await answer(response)).toEqual([201, undefined]);
    expect(rows(h)).toEqual({ entries: 1, dates: 1 });
  });

  it("refuses a day without a statement, a statement without a day or signature, and a statement on the host's value and document paths", async () => {
    const h = await host();
    const blob = await clientBlob(h);
    const unsigned = without(request(blob), "dates_statement", "dates_signature");
    expect(await answer(await post(h, unsigned))).toEqual([400, "sealed-dates-unsigned"]);
    const dayless = without(request(blob), "valid_until");
    expect(await answer(await post(h, dayless))).toEqual([400, "validation-failed"]);
    const withoutSignature = without(request(blob), "dates_signature");
    expect(await answer(await post(h, withoutSignature))).toEqual([400, "validation-failed"]);
    const signed = request(blob);
    const value = { scope: "acme", kind: "id-card", subject: SUBJECT, value: "ERFUNDEN-AUSWEIS-0815", valid_until: "2027-01-31", dates_statement: signed.dates_statement, dates_signature: signed.dates_signature };
    expect(await answer(await post(h, value))).toEqual([400, "validation-failed"]);
    const form = new FormData();
    for (const [key, text] of Object.entries({ scope: "acme", kind: "contract", subject: JSON.stringify(SUBJECT), document_date: "2026-10-01", dates_statement: String(signed.dates_statement), dates_signature: String(signed.dates_signature) })) form.append(key, text);
    form.append("file", new Blob([Buffer.from("erfundenes Dokument")], { type: "application/pdf" }), "doc.pdf");
    const document = await h.f.app.request("/v1/sealed", { method: "POST", headers: { "cf-access-jwt-assertion": h.jwt }, body: form });
    expect(await answer(document)).toEqual([400, "validation-failed"]);
    expect([h.gate.spawns, rows(h)]).toEqual([0, { entries: 0, dates: 0 }]);
  });

  it("answers every cheap refusal before ssh-keygen is spawned and writes nothing", async () => {
    const h = await host();
    const blob = await clientBlob(h);
    const statement = statementFor(blob);
    const cases: [string, Record<string, unknown>, number, string][] = [
      ["not canonical", request(blob, { text: JSON.stringify(statement, null, 1) }), 400, "sealed-statement-not-canonical"],
      ["unknown key", request(blob, { text: canonicalJson({ ...statement, label: "x" }) }), 400, "sealed-statement-invalid"],
      ["instance", request(blob, { change: { instance: "inst-b" } }), 400, "sealed-dates-mismatch"],
      ["scope", request(blob, { change: { scope: "beta" } }), 400, "sealed-dates-mismatch"],
      ["sid", request(blob, { change: { sid: "s0002" } }), 400, "sealed-dates-mismatch"],
      ["n other than 1", request(blob, { change: { n: 2 } }), 400, "sealed-dates-mismatch"],
      ["another blob", request(blob, { change: { blob_sha256: "b".repeat(64) } }), 400, "sealed-dates-mismatch"],
      ["valid_until", request(blob, { change: { valid_until: "2027-02-01" } }), 400, "sealed-dates-mismatch"],
      ["document_date", request(blob, { change: { document_date: "2026-10-01" } }), 400, "sealed-dates-mismatch"],
      ["future", request(blob, { change: { at: new Date(NOW.getTime() + 6 * 60_000).toISOString() } }), 400, "sealed-statement-future"],
      ["unknown strict epoch", request(blob, { change: { strict_epoch: 9 } }), 409, "sealed-dates-epoch"],
    ];
    for (const [name, payload, status, code] of cases) expect(await answer(await post(h, payload)), name).toEqual([status, code]);
    expect([h.gate.spawns, rows(h)]).toEqual([0, { entries: 0, dates: 0 }]);
  });

  it("refuses a strict epoch a rebase voided (409) and one below the blob's (S5) before a spawn", async () => {
    const h = await host();
    const db = scopeDb(h);
    const first = strictSet(keys, 1);
    const second = await pinIn(db, "acme", strictSet(keys, 2), false);
    await pinIn(db, "acme", { ...strictSet(keys, 3), supersedes: { base: 1, base_sha256: setSha(first), voided: [setSha(second)] } }, false);
    const blob = await clientBlob(h);
    expect(await answer(await post(h, request(blob, { change: { strict_epoch: 2 } })))).toEqual([409, "sealed-dates-epoch"]);
    const floored = await host({ strictUnder: 2 });
    const under = await clientBlob(floored);
    expect(await answer(await post(floored, request(under, { change: { strict_epoch: 1 } })))).toEqual([400, "sealed-dates-mismatch"]);
    expect((await post(floored, request(under, { change: { strict_epoch: 2 } }))).status).toBe(201);
    expect([h.gate.spawns, floored.gate.spawns]).toEqual([0, 1]);
  });

  it("refuses a foreign signer, a malformed signature and one over other bytes", async () => {
    const h = await host();
    const blob = await clientBlob(h);
    const other = sshSign(keys.recovery, DATES, Buffer.from(canonicalJson(statementFor(blob, { valid_until: "2027-03-01" }))));
    const cases: [Record<string, unknown>, string][] = [
      [request(blob, { key: stranger }), "sealed-not-a-signer"],
      [request(blob, { signature: "keine Signatur" }), "sealed-signature-malformed"],
      [request(blob, { signature: other }), "sealed-signature-invalid"],
      [request(blob, { key: keys.interactiveKey }), "sealed-not-a-signer"],
    ];
    for (const [payload, code] of cases) expect(await answer(await post(h, payload)), code).toEqual([400, code]);
    expect(rows(h)).toEqual({ entries: 0, dates: 0 });
  });

  it("answers 409 sealed-dates-epoch and writes nothing when a rebase voids the named epoch between the signature check and commitSeal", async () => {
    const h = await host();
    const db = scopeDb(h);
    const second = await pinIn(db, "acme", strictSet(keys, 2), false);
    h.gate.after = async () => {
      h.gate.after = null;
      await pinIn(db, "acme", { ...strictSet(keys, 3), supersedes: { base: 1, base_sha256: setSha(strictSet(keys, 1)), voided: [setSha(second)] } }, false);
    };
    expect(await answer(await post(h, request(await clientBlob(h), { change: { strict_epoch: 2 } })))).toEqual([409, "sealed-dates-epoch"]);
    expect([h.gate.spawns, rows(h)]).toEqual([1, { entries: 0, dates: 0 }]);
  });

  it("gives a grant one place at a time (503 sealed-busy with Retry-After) and holds the instance limit across grants", async () => {
    for (const across of [false, true]) {
      const h = await host(across ? { budget: new SpawnBudget(1) } : {});
      h.f.person(BERTA, ["beta"], ["read", "sealed-write"]);
      const second = across ? await h.f.sign({ email: BERTA }, { aud: AUD.api }) : h.jwt;
      let release = (): void => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered = (): void => undefined;
      const inside = new Promise<void>((resolve) => {
        entered = resolve;
      });
      h.gate.after = () => {
        entered();
        return held;
      };
      const first = post(h, request(await clientBlob(h)));
      await inside;
      h.gate.after = null;
      const busy = await post(h, request(await clientBlob(h, {}, "beta"), { scope: "beta" }), second);
      expect([busy.status, (await body(busy)).error, busy.headers.get("retry-after")], String(across)).toEqual([503, "sealed-busy", "10"]);
      release();
      expect((await first).status).toBe(201);
      expect([h.gate.spawns, rows(h, "beta")]).toEqual([1, { entries: 0, dates: 0 }]);
      expect(scopeDb(h, "beta").prepare("SELECT operation, outcome, refs FROM search_log WHERE outcome = 503").all(), String(across)).toEqual([{ operation: "seal", outcome: 503, refs: "[]" }]);
      expect((await post(h, request(await clientBlob(h, {}, "beta"), { scope: "beta" }), second)).status).toBe(201);
    }
  });
});

describe("prepareClientSeal holds the rule itself (S2)", () => {
  it("refuses a client day without a statement, whatever path calls the store", async () => {
    const h = await host();
    const blob = await clientBlob(h);
    const ctx = { scope: "acme", scopeTier: "standard" as const, config: { kinds: { "id-card": { form: "value" as const, valid_until: true } }, subject_types: ["person"] } };
    const input = { kind: "id-card", subject: SUBJECT, form: "value" as const, mediaType: null, sid: "s0001", epoch: 1, blob, createdBy: "person:1" };
    const env = { instance: "inst-a", now: NOW };
    expect(prepareClientSeal(scopeDb(h), ctx, { ...input, validUntil: "2027-01-31" }, env)).toEqual({ ok: false, code: "sealed-dates-unsigned" });
    expect(prepareClientSeal(scopeDb(h), ctx, input, env).ok).toBe(true);
  });
});

describe("the report doctor reads for sealed-dates-unbound (16.14 4e-1b)", () => {
  it("names a client version with a day and no row, counts a host version with a day, and leaves a bound one out", async () => {
    const h = await host();
    expect((await post(h, request(await clientBlob(h)))).status).toBe(201);
    const value = { scope: "acme", kind: "id-card", subject: SUBJECT, value: "ERFUNDEN-AUSWEIS-4711", valid_until: "2027-05-01" };
    expect((await post(h, value)).status).toBe(201);
    const db = scopeDb(h);
    sealedInsert(db, "sealed_entry", entry(3, { kind: "id-card", origin: "client", created_by: "person:1" }));
    sealedInsert(db, "sealed_version", sealedVersion("acme-s0003", 1, { valid_until: "2027-01-01" }));
    const report = verificationReport(db, "acme");
    expect([report.dates_unbound, report.dates_stated]).toEqual([[{ ref: "groundnote:sealed/acme/s0003@1" }], 1]);
  });
});

describe("GET /v1/sealed/dates (16.14 4e-4)", () => {
  const REF = "groundnote:sealed/acme/s0001@1";

  function get(h: Host, query: string, jwt = h.jwt): Promise<Response> {
    return Promise.resolve(h.f.app.request(`/v1/sealed/dates?${query}`, { headers: { "cf-access-jwt-assertion": jwt } }));
  }

  const ask = (ref: string): string => `ref=${encodeURIComponent(ref)}`;

  async function grant(h: Host, email: string, scopes: string[], rights: ("read" | "sealed-write" | "propose")[]): Promise<string> {
    h.f.person(email, scopes, rights);
    return h.f.sign({ email }, { aud: AUD.api });
  }

  /** A client version with a day and no statement, as one sealed before 4e-1b or whose row the host dropped. */
  function unboundClient(h: Host, seq: number): void {
    const db = scopeDb(h);
    const id = `acme-s${String(seq).padStart(4, "0")}`;
    sealedInsert(db, "sealed_entry", entry(seq, { kind: "id-card", origin: "client", created_by: "person:1" }));
    sealedInsert(db, "sealed_version", sealedVersion(id, 1, { valid_until: "2027-01-01" }));
    sealedInsert(db, "sealed_blob", blobRow(id, 1, 1, ageBlob(`erfunden-${String(seq)}`)));
  }

  it("answers a bound version with the stored statement verbatim and the blob of generation 1, without a spawn", async () => {
    const h = await host();
    const blob = await clientBlob(h);
    const payload = request(blob);
    expect((await post(h, payload)).status).toBe(201);
    const response = await get(h, ask(REF));
    expect(response.status).toBe(200);
    expect(SealedDatesView.parse(await response.json())).toEqual({
      contract: "groundnote-sealed/1", ref: REF, origin: "client", valid_until: "2027-01-31", document_date: null,
      blob: { sha256: shaOf(blob), tier: "standard", epoch: 1 }, dates: { statement: payload.dates_statement, signature: payload.dates_signature },
    });
    expect(h.gate.spawns).toBe(1);
  });

  it("answers an unbound client version and a host-sealed version with dates null, and holds no value, label, subject or media type", async () => {
    const h = await host();
    const value = { scope: "acme", kind: "id-card", subject: SUBJECT, value: "ERFUNDEN-AUSWEIS-4711", valid_until: "2027-05-01" };
    expect((await post(h, value)).status).toBe(201);
    unboundClient(h, 2);
    const hostSealed = await get(h, ask(REF));
    const text = await hostSealed.text();
    expect(SealedDatesView.parse(JSON.parse(text))).toMatchObject({ origin: "person", valid_until: "2027-05-01", document_date: null, dates: null, blob: { tier: "standard", epoch: 1 } });
    for (const leak of ["ERFUNDEN-AUSWEIS-4711", "crm", "k-1", "id-card", "media_type", "subject"]) expect(text).not.toContain(leak);
    const unbound = SealedDatesView.parse(await (await get(h, ask("groundnote:sealed/acme/s0002@1"))).json());
    expect(unbound).toMatchObject({ ref: "groundnote:sealed/acme/s0002@1", origin: "client", valid_until: "2027-01-01", dates: null });
    expect(h.gate.spawns).toBe(0);
  });

  it("answers ref-invalid for a ref out of form, without @n, given twice or beside another key, and 404 for an unknown sid or n", async () => {
    const h = await host();
    expect((await post(h, request(await clientBlob(h)))).status).toBe(201);
    const invalid = ["", "ref=groundnote%3Asealed%2Facme%2Fs0001", ask("groundnote:sealed/acme/s1@1"), ask("sealed/acme/s0001@1"), `${ask(REF)}&${ask(REF)}`, `${ask(REF)}&scope=acme`];
    for (const query of invalid) expect(await answer(await get(h, query)), query).toEqual([400, "ref-invalid"]);
    expect(await answer(await get(h, ask("groundnote:sealed/acme/s0009@1")))).toEqual([404, "sealed-unknown"]);
    expect(await answer(await get(h, ask("groundnote:sealed/acme/s0001@2")))).toEqual([404, "version-unknown"]);
  });

  it("keeps the order of 4b: sealed-off before the 403, the 403 before the ref, the grant's scope and scope-locked before sealed-scope-off and existence", async () => {
    const off = await accessApp(["acme"], { config: { instance: "inst-a" } });
    open.push(off);
    off.person(ANNA, ["acme"], ["sealed-write"]);
    const offJwt = await off.sign({ email: ANNA }, { aud: AUD.api });
    expect(await answer(await off.app.request("/v1/sealed/dates?ref=kaputt", { headers: { "cf-access-jwt-assertion": offJwt } }))).toEqual([409, "sealed-off"]);

    const h = await host();
    const writer = await grant(h, BERTA, ["acme"], ["sealed-write"]);
    expect((await get(h, "ref=kaputt", writer)).status).toBe(403);
    expect((await get(h, ask("groundnote:sealed/gamma/s0001@1"), writer)).status).toBe(403);

    for (const locked of [false, true]) {
      const partly = await accessApp(["acme", "beta"], { config: { instance: "inst-a", sealed: { ...SEALED, scopes: { acme: { tier: "standard" } } } } });
      open.push(partly);
      partly.person(ANNA, ["acme", "beta"], ["read"]);
      if (locked) partly.stores.ops.raiseVersionCount("beta", 999);
      const reader = await partly.sign({ email: ANNA }, { aud: AUD.api });
      const at = (ref: string): Promise<Response> => Promise.resolve(partly.app.request(`/v1/sealed/dates?${ask(ref)}`, { headers: { "cf-access-jwt-assertion": reader } }));
      expect(await answer(await at("groundnote:sealed/gamma/s0009@1"))).toEqual([403, "scope-not-allowed"]);
      expect(await answer(await at("groundnote:sealed/beta/s0009@1"))).toEqual(locked ? [503, "scope-locked"] : [409, "sealed-scope-off"]);
    }
  });

  it("answers one byte-equal scope-not-allowed for an existing and an unknown sid of a scope outside the grant", async () => {
    const h = await host();
    expect((await post(h, request(await clientBlob(h)))).status).toBe(201);
    const outside = await grant(h, BERTA, ["beta"], ["read"]);
    const existing = await get(h, ask(REF), outside);
    const unknown = await get(h, ask("groundnote:sealed/acme/s0009@1"), outside);
    expect([existing.status, unknown.status]).toEqual([403, 403]);
    expect(await existing.text()).toBe(await unknown.text());
  });

  it("logs the outcome without a ref", async () => {
    const h = await host();
    expect((await post(h, request(await clientBlob(h)))).status).toBe(201);
    expect((await get(h, ask(REF))).status).toBe(200);
    expect((await get(h, ask("groundnote:sealed/acme/s0009@1"))).status).toBe(404);
    expect(scopeDb(h).prepare("SELECT outcome, refs FROM search_log WHERE operation = 'read_sealed_dates' ORDER BY rowid").all()).toEqual([
      { outcome: 200, refs: "[]" },
      { outcome: 404, refs: "[]" },
    ]);
  });
});
