import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import type { Right } from "../../src/db/ops-store.js";
import { SealedList } from "../../src/sealed/list.js";
import { SealedMeta } from "../../src/sealed/meta.js";
import { seedEntity } from "../graph/support.js";
import { insert } from "../support/db.js";
import { ageBlob, blob, entry, FINGERPRINT, sealedInsert, sealedVersion, seedResealed, seedSealed, sha256, SIGNATURE, subject, type SealedRow } from "../support/sealed.js";
import { accessApp, AUD, body, type AppFixture } from "./fixture.js";

// The host readers of the sealed store (architecture.md §16.10, §16.15 5b): `GET /v1/sealed` and `GET /v1/sealed/resolve`.
// Names, values, grants and signatures are invented.

const ANNA = "anna@example.org";
const BERTA = "berta@example.org";
const NAME = "Erika Beispiel";
const LABEL = "Name acme-e0001";
const VALUE = "erfundener Wert";
const SEALED = { scopes: { acme: { tier: "standard" }, beta: { tier: "standard" } }, kinds: { "tax-id": { form: "value" } } };

const open: AppFixture[] = [];
afterEach(() => {
  for (const f of open.splice(0)) f.close();
});

interface Host {
  f: AppFixture;
  db: Db;
  /** `read` in acme and beta. */
  reader: string;
  /** `sealed-write` and `sealed-release` in acme and beta, no `read`. */
  writer: string;
}

/**
 * Entity `acme-e0001` (named `NAME`) and the rows of `seedSealed`: s0001 a value of that entity with `LABEL` on its subject
 * row, s0002 an intake document resolved to `crm:K-1001`, both unconfirmed.
 */
async function host(options: { sealed?: unknown; readerRights?: Right[] } = {}): Promise<Host> {
  const sealed = options.sealed === null ? undefined : (options.sealed ?? SEALED);
  const f = await accessApp(["acme", "beta"], { config: { instance: "inst-a", ...(sealed === undefined ? {} : { sealed }) } });
  open.push(f);
  f.person(ANNA, ["acme", "beta"], options.readerRights ?? ["read"]);
  f.person(BERTA, ["acme", "beta"], ["sealed-write", "sealed-release"]);
  const db = f.stores.scopes.open("acme");
  seedEntity(db, { name: NAME, type: "person", status: "active" });
  seedSealed(db);
  return { f, db, reader: await f.sign({ email: ANNA }, { aud: AUD.api }), writer: await f.sign({ email: BERTA }, { aud: AUD.api }) };
}

function get(h: Host, path: string, jwt = h.reader): Promise<Response> {
  return Promise.resolve(h.f.app.request(path, { headers: { "cf-access-jwt-assertion": jwt } }));
}

const resolvePath = (ref: string): string => `/v1/sealed/resolve?ref=${encodeURIComponent(ref)}`;

async function answer(response: Response): Promise<[number, unknown]> {
  return [response.status, (await body(response)).error];
}

const currentBlob = (db: Db, entryId: string, n: number): string =>
  (db.prepare("SELECT blob_sha256 FROM sealed_blob WHERE entry_id = ? AND n = ? ORDER BY gen DESC LIMIT 1").get(entryId, n) as { blob_sha256: string }).blob_sha256;

/** A confirmation of the version's current blob as a fixture row: no writer of `sealed_event` before PR 6 (R8). */
function confirm(db: Db, sid: string, n: number, by: "signer" | "policy", at = "2026-11-10T10:00:00Z"): void {
  const entryId = `acme-${sid}`;
  const hash = currentBlob(db, entryId, n);
  const statement = { v: 1, instance: "inst-a", scope: "acme", sid, n, blob_sha256: hash, subject: { type: "unresolved" }, subject_label: null, at };
  sealedInsert(db, "sealed_event", {
    entry_id: entryId, n, blob_sha256: hash, kind: "confirm", at, by: by === "signer" ? FINGERPRINT : "policy",
    statement: JSON.stringify(statement), signature: by === "signer" ? SIGNATURE : null, reason_code: null,
  });
}

/** A further version `n` of the entry with its own blob and an unresolved subject. */
function newVersion(db: Db, sid: string, n: number, overrides: SealedRow = {}): void {
  const entryId = `acme-${sid}`;
  sealedInsert(db, "sealed_version", sealedVersion(entryId, n, { created_at: "2026-11-11T09:00:00Z", ...overrides }));
  sealedInsert(db, "sealed_version_subject", subject(entryId, n, 1, { at: "2026-11-11T09:00:00Z" }));
  sealedInsert(db, "sealed_blob", blob(entryId, n, 1, ageBlob(`erfunden-${sid}-${String(n)}`)));
}

/** Entries `from`…`to` of kind `kind`, each one unresolved value version. */
function entries(db: Db, from: number, to: number, kind = "tax-id"): void {
  for (let seq = from; seq <= to; seq++) {
    const id = `acme-s${String(seq).padStart(4, "0")}`;
    sealedInsert(db, "sealed_entry", entry(seq, { kind }));
    sealedInsert(db, "sealed_version", sealedVersion(id, 1));
    sealedInsert(db, "sealed_version_subject", subject(id, 1, 1));
    sealedInsert(db, "sealed_blob", blob(id, 1, 1, ageBlob(`erfunden-${String(seq)}`)));
  }
}

async function resolved(h: Host, ref: string): Promise<SealedMeta> {
  const response = await get(h, resolvePath(ref));
  expect(response.status, ref).toBe(200);
  return SealedMeta.parse(await response.json());
}

async function listed(h: Host, query: string): Promise<SealedList> {
  const response = await get(h, `/v1/sealed?${query}`);
  expect(response.status, query).toBe(200);
  return SealedList.parse(await response.json());
}

describe("the order of the readers (16.15 5b)", () => {
  it("answers sealed-off first, also to a grant without read", async () => {
    const h = await host({ sealed: null });
    for (const jwt of [h.reader, h.writer]) {
      expect(await answer(await get(h, "/v1/sealed?kaputt=1", jwt))).toEqual([409, "sealed-off"]);
      expect(await answer(await get(h, "/v1/sealed/resolve?ref=kaputt", jwt))).toEqual([409, "sealed-off"]);
    }
  });

  it("refuses a grant without read before the query, byte-equal for a known and an unknown entry, scope or form", async () => {
    const h = await host();
    const paths = [
      resolvePath("groundnote:sealed/acme/s0001@1"), resolvePath("groundnote:sealed/acme/s0009"), resolvePath("groundnote:sealed/gamma/s0001"), "/v1/sealed/resolve?ref=kaputt",
      "/v1/sealed?scope=acme", "/v1/sealed?scope=acme&subject=entity%2Facme-e0001", "/v1/sealed?scope=gamma", "/v1/sealed?kaputt=1",
    ];
    const texts = new Set<string>();
    for (const path of paths) {
      const response = await get(h, path, h.writer);
      expect(response.status, path).toBe(403);
      texts.add(await response.text());
    }
    expect([...texts]).toHaveLength(1);
    expect(JSON.parse([...texts][0] ?? "")).toMatchObject({ error: "channel-not-allowed" });
  });

  it("answers ref-invalid for a ref out of form, given twice or beside another key, and validation-failed for the list's query", async () => {
    const h = await host();
    const ref = "ref=groundnote%3Asealed%2Facme%2Fs0001";
    for (const query of ["", "ref=kaputt", "ref=groundnote%3Asealed%2Facme%2Fs1", "ref=sealed%2Facme%2Fs0001", `${ref}&${ref}`, `${ref}&scope=acme`, "ref=groundnote%3Asealed%2Facme%2Fs0001%400"]) {
      expect(await answer(await get(h, `/v1/sealed/resolve?${query}`)), query).toEqual([400, "ref-invalid"]);
    }
    const lists = ["", "scope=Acme", "scope=acme&scope=acme", "scope=acme&kind=Tax", "scope=acme&after=7", "scope=acme&subject=Erika", "scope=acme&subject=entity%2Fx", "scope=acme&page=2", "scope=acme&kind=tax-id&kind=tax-id"];
    for (const query of lists) expect(await answer(await get(h, `/v1/sealed?${query}`)), query).toEqual([400, "validation-failed"]);
  });

  it("checks the grant's scope and scope-locked before sealed-scope-off, and all three before existence", async () => {
    for (const locked of [false, true]) {
      const h = await host({ sealed: { ...SEALED, scopes: { acme: { tier: "standard" } } } });
      if (locked) h.f.stores.ops.raiseVersionCount("beta", 999);
      expect(await answer(await get(h, resolvePath("groundnote:sealed/gamma/s0009")))).toEqual([403, "scope-not-allowed"]);
      expect(await answer(await get(h, "/v1/sealed?scope=gamma"))).toEqual([403, "scope-not-allowed"]);
      const beta = locked ? [503, "scope-locked"] : [409, "sealed-scope-off"];
      expect(await answer(await get(h, resolvePath("groundnote:sealed/beta/s0009")))).toEqual(beta);
      expect(await answer(await get(h, "/v1/sealed?scope=beta"))).toEqual(beta);
    }
  });

  it("answers one byte-equal scope-not-allowed for an existing and an unknown sid of a scope outside the grant", async () => {
    const h = await host();
    h.f.person("carla@example.org", ["beta"], ["read"]);
    const outside = await h.f.sign({ email: "carla@example.org" }, { aud: AUD.api });
    const existing = await get(h, resolvePath("groundnote:sealed/acme/s0001@1"), outside);
    const unknown = await get(h, resolvePath("groundnote:sealed/acme/s0009"), outside);
    const list = await get(h, "/v1/sealed?scope=acme", outside);
    expect([existing.status, unknown.status, list.status]).toEqual([403, 403, 403]);
    const text = await existing.text();
    expect([await unknown.text(), await list.text()]).toEqual([text, text]);
  });

  it("answers sealed-unknown, version-unknown and sealed-pending only after the scope, in that order", async () => {
    const h = await host();
    expect(await answer(await get(h, resolvePath("groundnote:sealed/acme/s0009")))).toEqual([404, "sealed-unknown"]);
    expect(await answer(await get(h, resolvePath("groundnote:sealed/acme/s0009@1")))).toEqual([404, "sealed-unknown"]);
    expect(await answer(await get(h, resolvePath("groundnote:sealed/acme/s0001@2")))).toEqual([404, "version-unknown"]);
    expect(await answer(await get(h, resolvePath("groundnote:sealed/acme/s0001")))).toEqual([409, "sealed-pending"]);
  });
});

describe("GET /v1/sealed/resolve (16.15 5b, 16.6)", () => {
  it("resolves a ref without @n to the last confirmed version, which a newer pending one does not displace", async () => {
    const h = await host();
    confirm(h.db, "s0001", 1, "signer");
    newVersion(h.db, "s0001", 2);
    const unversioned = await resolved(h, "groundnote:sealed/acme/s0001");
    expect(unversioned).toMatchObject({ ref: "groundnote:sealed/acme/s0001@1", status: "active", confirmed: { at: "2026-11-10T10:00:00Z", by: "signer" }, version: 1, current: true, versions: 2 });
    expect(await resolved(h, "groundnote:sealed/acme/s0001@1")).toEqual(unversioned);
    expect(await resolved(h, "groundnote:sealed/acme/s0001@2")).toMatchObject({ status: "pending", confirmed: null, version: 2, current: false, versions: 2 });
  });

  it("moves current to a newer version once it is confirmed, and shows a policy confirmation as such", async () => {
    const h = await host();
    confirm(h.db, "s0001", 1, "signer");
    newVersion(h.db, "s0001", 2);
    confirm(h.db, "s0001", 2, "policy", "2026-11-11T10:00:00.250Z");
    expect(await resolved(h, "groundnote:sealed/acme/s0001")).toMatchObject({ version: 2, status: "active", current: true, confirmed: { at: "2026-11-11T10:00:00.250Z", by: "policy" } });
    expect(await resolved(h, "groundnote:sealed/acme/s0001@1")).toMatchObject({ status: "active", current: false, confirmed: { by: "signer" } });
  });

  it("lets a signer's confirmation win over a later policy one, and keeps the newest signer instant", async () => {
    const h = await host();
    confirm(h.db, "s0001", 1, "signer", "2026-11-10T10:00:00Z");
    confirm(h.db, "s0001", 1, "signer", "2026-11-10T11:00:00Z");
    confirm(h.db, "s0001", 1, "policy", "2026-11-10T12:00:00Z");
    expect((await resolved(h, "groundnote:sealed/acme/s0001")).confirmed).toEqual({ at: "2026-11-10T11:00:00Z", by: "signer" });
  });

  it("counts a confirmation for a re-sealed blob through the stored map from the blob it names (Q13, 16.19 4j-2)", async () => {
    const h = await host();
    confirm(h.db, "s0001", 1, "signer");
    seedResealed(h.db, "acme-s0001", 1, ageBlob("erfunden neu versiegelt"));
    expect(await resolved(h, "groundnote:sealed/acme/s0001")).toMatchObject({ status: "active", confirmed: { by: "signer" }, current: true });
    expect(await resolved(h, "groundnote:sealed/acme/s0001@1")).toMatchObject({ status: "active", confirmed: { by: "signer" }, current: true });
  });

  it("shows a signed lock without a later unlock as locked for the whole entry", async () => {
    const h = await host();
    confirm(h.db, "s0001", 1, "signer");
    const lock = (kind: "lock" | "unlock", at: string): void => {
      sealedInsert(h.db, "sealed_event", { entry_id: "acme-s0001", n: null, blob_sha256: null, kind, at, by: FINGERPRINT, statement: JSON.stringify({ v: 1, scope: "acme", sid: "s0001", at }), signature: SIGNATURE, reason_code: null });
    };
    lock("lock", "2026-11-10T11:00:00Z");
    expect(await resolved(h, "groundnote:sealed/acme/s0001")).toMatchObject({ status: "locked", confirmed: { by: "signer" }, current: true });
    lock("unlock", "2026-11-10T12:00:00Z");
    expect((await resolved(h, "groundnote:sealed/acme/s0001")).status).toBe("active");
  });

  it("answers the document's media type and size bucket, never a value, label, name, hash or signer", async () => {
    const h = await host();
    confirm(h.db, "s0001", 1, "signer");
    confirm(h.db, "s0002", 1, "signer");
    for (const ref of ["groundnote:sealed/acme/s0001", "groundnote:sealed/acme/s0002"]) {
      const text = await (await get(h, resolvePath(ref))).text();
      for (const leak of [VALUE, LABEL, NAME, sha256(ageBlob(VALUE)), FINGERPRINT, "signature", "statement"]) expect(text, ref).not.toContain(leak);
    }
    expect(await resolved(h, "groundnote:sealed/acme/s0002")).toMatchObject({
      form: "document", origin: "intake", subject: { type: "external", system: "crm", key: "K-1001" }, tier: "strict", document: { media_type: "application/pdf", size_bucket: 65536 }, document_date: "2026-10-01",
    });
  });
});

describe("GET /v1/sealed (16.15 5b)", () => {
  it("lists one item per entry in sid order, of its last confirmed version or its newest, every item SealedMeta", async () => {
    const h = await host();
    confirm(h.db, "s0001", 1, "signer");
    newVersion(h.db, "s0001", 2);
    newVersion(h.db, "s0002", 2, { media_type: "application/pdf", size_bucket: 65536 });
    const page = await listed(h, "scope=acme");
    expect(page.items.map((item) => [item.ref, item.current, item.status])).toEqual([
      ["groundnote:sealed/acme/s0001@1", true, "active"],
      ["groundnote:sealed/acme/s0002@2", false, "pending"],
    ]);
    expect([page.contract, page.merged_from, page.next]).toEqual(["groundnote-sealed/1", [], null]);
  });

  it("pages by 50 with next, and after continues behind the sid given", async () => {
    const h = await host();
    entries(h.db, 3, 120);
    const first = await listed(h, "scope=acme");
    expect([first.items.length, first.items[0]?.ref, first.items[49]?.ref, first.next]).toEqual([50, "groundnote:sealed/acme/s0001@1", "groundnote:sealed/acme/s0050@1", "s0050"]);
    const second = await listed(h, `scope=acme&after=${first.next ?? ""}`);
    expect([second.items[0]?.ref, second.next]).toEqual(["groundnote:sealed/acme/s0051@1", "s0100"]);
    const last = await listed(h, `scope=acme&after=${second.next ?? ""}`);
    expect([last.items.length, last.items.at(-1)?.ref, last.next]).toEqual([20, "groundnote:sealed/acme/s0120@1", null]);
    const exact = await listed(h, "scope=acme&after=s0070");
    expect([exact.items.length, exact.next]).toEqual([50, null]);
  });

  it("filters by kind and by the subject of the version shown; an unknown subject or kind is an empty page", async () => {
    const h = await host();
    entries(h.db, 3, 4, "iban");
    expect((await listed(h, "scope=acme&kind=iban")).items.map((item) => item.ref)).toEqual(["groundnote:sealed/acme/s0003@1", "groundnote:sealed/acme/s0004@1"]);
    expect((await listed(h, "scope=acme&subject=entity%2Facme-e0001")).items.map((item) => item.ref)).toEqual(["groundnote:sealed/acme/s0001@1"]);
    expect((await listed(h, "scope=acme&subject=crm%3AK-1001")).items.map((item) => item.ref)).toEqual(["groundnote:sealed/acme/s0002@1"]);
    expect((await listed(h, "scope=acme&subject=unresolved")).items.map((item) => item.ref)).toEqual(["groundnote:sealed/acme/s0003@1", "groundnote:sealed/acme/s0004@1"]);
    // s0002 was unresolved at seq 1 and resolved by its row seq 2: only the current row counts.
    expect((await listed(h, "scope=acme&subject=unresolved&kind=id-card-scan")).items).toEqual([]);
    for (const query of ["scope=acme&kind=passport", "scope=acme&subject=entity%2Facme-e0099", "scope=acme&subject=crm%3AK-9999", "scope=beta"]) {
      expect(await listed(h, query), query).toEqual({ contract: "groundnote-sealed/1", items: [], merged_from: [], next: null });
    }
  });

  it("matches the subject of the version shown, not of another version of the entry", async () => {
    const h = await host();
    confirm(h.db, "s0001", 1, "signer");
    newVersion(h.db, "s0001", 2);
    expect((await listed(h, "scope=acme&subject=entity%2Facme-e0001")).items.map((item) => item.ref)).toEqual(["groundnote:sealed/acme/s0001@1"]);
    expect((await listed(h, "scope=acme&subject=unresolved")).items).toEqual([]);
  });

  it("lists the entries of a merged-away entity under the survivor with merged_from and their own subject, as entity_resolve follows the merge, and no longer after a split", async () => {
    const h = await host();
    const given = seedEntity(h.db, { name: "Erika B.", type: "person", status: "active" });
    entries(h.db, 3, 3);
    sealedInsert(h.db, "sealed_version_subject", subject("acme-s0003", 1, 2, { subject_type: "entity", subject_ref: `entity/${given}`, subject_label: "Name zwei", by: "person:1" }));
    const base = { id: given, type: "person", name: "Erika B.", aliases: "[]", parent_id: null, valid_from: "2026-11-01", evidence: null, reason: "seeded" };
    insert(h.db, "entity_version", { ...base, version: 3, status: "archived", valid_to: "2026-11-02", change: "archive", channel: "approval", changed_by: "person:1", changed_at: "2026-11-02T10:00:00Z" });
    const decided = { decided_by: "person:1", decided_by_identity: ANNA, decided_at: "2026-11-02T10:00:00Z" };
    const none = JSON.stringify({ identifiers: [], links: [] });
    insert(h.db, "entity_merge", { ...decided, seq: 1, id: "acme-m0001", from_id: given, into_id: "acme-e0001", from_version: 3, reason: "dieselbe Person", moved: none });

    const survivorOf = async (): Promise<unknown> => ((await body(await get(h, `/v1/entities/resolve?scope=acme&q=${encodeURIComponent("Erika B.")}`))).candidates as { id: string }[])[0]?.id;
    expect(await survivorOf()).toBe("acme-e0001");
    const merged = await listed(h, "scope=acme&subject=entity%2Facme-e0001");
    expect(merged.merged_from).toEqual([given]);
    expect(merged.items.map((item) => [item.ref, item.subject])).toEqual([
      ["groundnote:sealed/acme/s0001@1", { type: "entity", ref: "entity/acme-e0001" }],
      ["groundnote:sealed/acme/s0003@1", { type: "entity", ref: `entity/${given}` }],
    ]);
    expect((await listed(h, `scope=acme&subject=entity%2F${given}`)).merged_from).toEqual([]);
    expect(JSON.stringify(merged)).not.toContain("Erika");

    insert(h.db, "entity_split", { ...decided, decided_at: "2026-11-03T10:00:00Z", seq: 1, id: "acme-s0001", merge_id: "acme-m0001", revived_version: 4, reason: "doch zwei", moved_back: none, undecided: none });
    insert(h.db, "entity_version", { ...base, version: 4, status: "active", valid_to: null, change: "revert", channel: "approval", changed_by: "person:1", changed_at: "2026-11-03T10:00:00Z" });
    expect(await survivorOf()).toBe(given);
    const split = await listed(h, "scope=acme&subject=entity%2Facme-e0001");
    expect([split.merged_from, split.items.map((item) => item.ref)]).toEqual([[], ["groundnote:sealed/acme/s0001@1"]]);
  });

  it("takes an after that names no entry: s0000 before the first, a sid past the last an empty page", async () => {
    // Sids have no gaps (`sealed-entry-gap`), so an unknown sid lies before the first or past the last.
    const h = await host();
    entries(h.db, 3, 4);
    expect((await listed(h, "scope=acme&after=s0000")).items.map((item) => item.ref)).toEqual(["s0001", "s0002", "s0003", "s0004"].map((sid) => `groundnote:sealed/acme/${sid}@1`));
    expect(await listed(h, "scope=acme&after=s0042")).toEqual({ contract: "groundnote-sealed/1", items: [], merged_from: [], next: null });
  });

  it("names two merged entities in merged_from sorted by id, whatever order they were merged in", async () => {
    const h = await host();
    const second = seedEntity(h.db, { name: "Erika Zwei", type: "person", status: "active" });
    const third = seedEntity(h.db, { name: "Erika Drei", type: "person", status: "active" });
    const decided = { decided_by: "person:1", decided_by_identity: ANNA, decided_at: "2026-11-02T10:00:00Z" };
    const none = JSON.stringify({ identifiers: [], links: [] });
    for (const [seq, id, name] of [[1, third, "Erika Drei"], [2, second, "Erika Zwei"]] as const) {
      insert(h.db, "entity_version", { id, type: "person", name, aliases: "[]", parent_id: null, valid_from: "2026-11-01", evidence: null, reason: "seeded", version: 3, status: "archived", valid_to: "2026-11-02", change: "archive", channel: "approval", changed_by: "person:1", changed_at: "2026-11-02T10:00:00Z" });
      insert(h.db, "entity_merge", { ...decided, seq, id: `acme-m000${String(seq)}`, from_id: id, into_id: "acme-e0001", from_version: 3, reason: "dieselbe Person", moved: none });
    }
    expect([second < third, (await listed(h, "scope=acme&subject=entity%2Facme-e0001")).merged_from]).toEqual([true, [second, third]]);
  });

  it("answers 500 for an entry without a version or a version without a subject row, never a page without it", async () => {
    const h = await host();
    sealedInsert(h.db, "sealed_entry", entry(3));
    expect((await get(h, "/v1/sealed?scope=acme")).status).toBe(500);
    const g = await host();
    sealedInsert(g.db, "sealed_entry", entry(3));
    sealedInsert(g.db, "sealed_version", sealedVersion("acme-s0003", 1));
    sealedInsert(g.db, "sealed_blob", blob("acme-s0003", 1, 1, ageBlob("erfunden-3")));
    expect((await get(g, "/v1/sealed?scope=acme")).status).toBe(500);
  });

  it("holds no value, label, name, hash or signer", async () => {
    const h = await host();
    confirm(h.db, "s0001", 1, "signer");
    const text = await (await get(h, "/v1/sealed?scope=acme")).text();
    for (const leak of [VALUE, LABEL, NAME, sha256(ageBlob(VALUE)), FINGERPRINT, "signature", "statement"]) expect(text).not.toContain(leak);
  });
});

describe("the access line of the readers", () => {
  it("logs list and resolve with their outcome and no ref", async () => {
    const h = await host();
    confirm(h.db, "s0001", 1, "signer");
    expect((await get(h, "/v1/sealed?scope=acme")).status).toBe(200);
    expect((await get(h, resolvePath("groundnote:sealed/acme/s0001"))).status).toBe(200);
    expect((await get(h, resolvePath("groundnote:sealed/acme/s0002"))).status).toBe(409);
    expect((await get(h, resolvePath("groundnote:sealed/acme/s0009"))).status).toBe(404);
    const rows = h.db.prepare("SELECT operation, outcome, refs FROM search_log WHERE operation IN ('list_sealed', 'resolve_sealed') ORDER BY rowid").all();
    expect(rows).toEqual([
      { operation: "list_sealed", outcome: 200, refs: "[]" },
      { operation: "resolve_sealed", outcome: 200, refs: "[]" },
      { operation: "resolve_sealed", outcome: 409, refs: "[]" },
      { operation: "resolve_sealed", outcome: 404, refs: "[]" },
    ]);
    const all = JSON.stringify(h.db.prepare("SELECT * FROM search_log").all());
    for (const leak of [LABEL, NAME, VALUE]) expect(all).not.toContain(leak);
  });
});
