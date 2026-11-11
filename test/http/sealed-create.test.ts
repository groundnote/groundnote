import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Right } from "../../src/db/ops-store.js";
import { buildExport } from "../../src/export/export.js";
import { vacuumInto } from "../../src/backup/snapshot.js";
import { seedEntity } from "../graph/support.js";
import { insert, tempDir } from "../support/db.js";
import { chainKeys, pinEpoch, standardSet, strictSet, type ChainKeys } from "../support/sealed-chain.js";
import { accessApp, AUD, body, type AppFixture } from "./fixture.js";

// `POST /v1/sealed` for a value (architecture.md §16.10, §16.13 3b). The value is invented and has no real format.

const VALUE = "ERFUNDEN-TESTWERT-7731";
const ANNA = "anna@example.org";
const SEALED = {
  scopes: { acme: { tier: "standard" } },
  kinds: { "tax-id": { form: "value", min_tier: "strict" }, "id-card-no": { form: "value" } },
};

let keys: ChainKeys;
beforeAll(async () => {
  keys = await chainKeys();
});

const open: AppFixture[] = [];
afterEach(() => {
  for (const f of open.splice(0)) f.close();
});

async function app(sealed: unknown = SEALED, rights: Right[] = ["read", "sealed-write"]): Promise<AppFixture & { entity: string }> {
  const f = await accessApp(["acme", "beta"], sealed === null ? {} : { config: { sealed } });
  f.person(ANNA, ["acme", "beta"], rights);
  open.push(f);
  return Object.assign(f, { entity: seedEntity(f.stores.scopes.open("acme"), { name: "Erika Beispiel", type: "person", status: "active" }) });
}

async function post(f: AppFixture & { entity: string }, change: Record<string, unknown> = {}): Promise<Response> {
  const jwt = await f.sign({ email: ANNA }, { aud: AUD.api });
  const request = { scope: "acme", kind: "tax-id", subject: { type: "entity", ref: `entity/${f.entity}` }, value: VALUE, ...change };
  return f.app.request("/v1/sealed", { method: "POST", headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json" }, body: JSON.stringify(request) });
}

/** Every file under `dir`, the scope file's `-wal` and `-shm` included. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

function holdsValue(bytes: Buffer): boolean {
  return [Buffer.from(VALUE, "utf8"), Buffer.from(Buffer.from(VALUE, "utf8").toString("base64"), "utf8")].some((needle) => bytes.includes(needle));
}

describe("POST /v1/sealed", () => {
  it("answers 409 sealed-off without the sealed block", async () => {
    const f = await app(null);
    const response = await post(f);
    expect(response.status).toBe(409);
    expect(await body(response)).toMatchObject({ error: "sealed-off" });
  });

  it("answers 409 sealed-scope-off for a scope outside sealed.scopes, after the grant's scope", async () => {
    const f = await app();
    const response = await post(f, { scope: "beta" });
    expect(response.status).toBe(409);
    expect(await body(response)).toMatchObject({ error: "sealed-scope-off" });
  });

  it("answers 403 without the right sealed-write", async () => {
    const f = await app(SEALED, ["read", "propose"]);
    const response = await post(f);
    expect(response.status).toBe(403);
    expect(f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM sealed_entry").get()).toEqual({ n: 0 });
  });

  it("refuses a body with a key it does not know, such as release or purposes, without echoing the value", async () => {
    const f = await app();
    for (const extra of [{ release: { auto_wait_s: 1 } }, { purposes: ["tax"] }]) {
      const response = await post(f, extra);
      expect(response.status).toBe(400);
      const text = await response.text();
      expect(JSON.parse(text)).toMatchObject({ error: "validation-failed" });
      expect(text).not.toContain(VALUE);
    }
  });

  it("answers 400 validation-failed for a valid_until that names no calendar day, never 500", async () => {
    const f = await app();
    for (const day of ["2026-13-01", "2026-02-32", "2026-02-30"]) {
      const response = await post(f, { valid_until: day });
      expect(response.status, day).toBe(400);
      expect(await body(response)).toMatchObject({ error: "validation-failed" });
    }
  });

  it("answers 400 sealed-valid-until-not-allowed for a kind without valid_until", async () => {
    const f = await app();
    const response = await post(f, { valid_until: "2030-01-31" });
    expect(response.status).toBe(400);
    expect(await body(response)).toMatchObject({ error: "sealed-valid-until-not-allowed" });
  });

  it("answers 201 with SealedMeta and puts a kind on the strict chain", async () => {
    const f = await app();
    await pinEpoch(f.stores.scopes.open("acme"), keys, strictSet(keys, 1, { "tax-id": "strict" }));
    const response = await post(f);
    expect(response.status).toBe(201);
    const text = await response.text();
    expect(text).not.toContain(VALUE);
    expect(JSON.parse(text)).toEqual({
      contract: "groundnote-sealed/1", ref: "groundnote:sealed/acme/s0001@1", kind: "tax-id", form: "value",
      subject: { type: "entity", ref: `entity/${f.entity}` }, status: "pending", origin: "person", confirmed: null, version: 1,
      current: false, versions: 1, tier: "strict", verified: "none", valid_until: null, document_date: null, document: null,
      created_at: expect.any(String) as string, changed_at: expect.any(String) as string,
    });
    expect(f.logs.join("\n")).not.toContain(VALUE);
  });

  it("logs a seal refused in prepare like one refused in commit, without a ref, the value or a name", async () => {
    const f = await app();
    const response = await post(f, { subject: { type: "entity", ref: "entity/acme-e9999" } });
    expect(response.status).toBe(404);
    const rows = f.stores.scopes.open("acme").prepare("SELECT operation, outcome, refs FROM search_log WHERE operation = 'seal'").all();
    expect(rows).toEqual([{ operation: "seal", outcome: 404, refs: "[]" }]);
    expect(JSON.stringify(rows)).not.toContain(VALUE);
  });

  it("tells a grant without read neither the type of an entity nor its tombstone; with read the exact codes stay", async () => {
    const answers = async (f: AppFixture & { entity: string }): Promise<unknown[]> => {
      const db = f.stores.scopes.open("acme");
      const department = seedEntity(db, { name: "Vertrieb", type: "department", status: "active" });
      insert(db, "redaction", { seq: 1, id: "acme-t0001", target: `entity/${f.entity}`, category: "other", decided_by: "person:1", decided_by_identity: ANNA, redacted_at: "2026-11-01T10:00:00Z" });
      const answered = [];
      for (const ref of ["entity/acme-e9999", `entity/${department}`, `entity/${f.entity}`]) {
        const response = await post(f, { subject: { type: "entity", ref } });
        answered.push([response.status, ((await body(response)) as { error: string }).error]);
      }
      return answered;
    };
    expect(await answers(await app(SEALED, ["sealed-write"]))).toEqual([[404, "sealed-subject-unknown"], [404, "sealed-subject-unknown"], [404, "sealed-subject-unknown"]]);
    expect(await answers(await app())).toEqual([[404, "sealed-subject-unknown"], [400, "sealed-subject-type"], [409, "redacted"]]);
  });

  it("runs two POSTs at the same time one after another through the queue", async () => {
    const f = await app();
    await pinEpoch(f.stores.scopes.open("acme"), keys, strictSet(keys, 1, { "tax-id": "strict" }));
    const responses = await Promise.all([post(f), post(f)]);
    expect(responses.map((response) => response.status)).toEqual([201, 201]);
    const refs = await Promise.all(responses.map(async (response) => ((await body(response)) as { ref: string }).ref));
    expect(refs.sort()).toEqual(["groundnote:sealed/acme/s0001@1", "groundnote:sealed/acme/s0002@1"]);
  });

  it("answers 409 sealed-kind-floor when the pinned strict head floors a kind the config sends to standard", async () => {
    const f = await app();
    const db = f.stores.scopes.open("acme");
    await pinEpoch(db, keys, strictSet(keys, 1, { "id-card-no": "strict" }));
    await pinEpoch(db, keys, standardSet(keys, 1, 1));
    const response = await post(f, { kind: "id-card-no" });
    expect(response.status).toBe(409);
    expect(await body(response)).toMatchObject({ error: "sealed-kind-floor" });
  });

  it("leaves the value in no file of the data dir, no backup copy and no export (byte test)", async () => {
    const f = await app();
    const db = f.stores.scopes.open("acme");
    await pinEpoch(db, keys, strictSet(keys, 1, { "tax-id": "strict" }));
    expect((await post(f)).status).toBe(201);
    // Free pages: a row written and deleted leaves its old bytes behind, so a delete would show a leak in them too.
    db.exec("CREATE TABLE scratch (x TEXT); INSERT INTO scratch VALUES (randomblob(8192)); DROP TABLE scratch;");
    const files = filesUnder(f.stores.dataDir);
    expect(files.some((file) => file.endsWith("-wal"))).toBe(true);
    for (const file of files) expect(holdsValue(readFileSync(file)), file).toBe(false);
    const copy = join(tempDir(), "acme.sqlite");
    await vacuumInto(join(f.stores.dataDir, "scopes", "acme.sqlite"), copy);
    expect(holdsValue(readFileSync(copy))).toBe(false);
    const exported = buildExport(db, { zone: "Europe/Berlin", now: new Date("2026-11-10T12:00:00Z") });
    expect(exported.files.length).toBeGreaterThan(0);
    for (const file of exported.files) expect(holdsValue(Buffer.from(file.content)), file.name).toBe(false);
  });
});
