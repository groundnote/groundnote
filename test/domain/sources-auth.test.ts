import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { bearerIdentity } from "../../src/db/ops-store.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { SOURCE_CONFLICT_MESSAGE } from "../../src/http/routes/sources.js";
import { newServiceToken } from "../../src/ops/app.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";
import { accessApp, body } from "../http/fixture.js";
import { jamieRequest, mailRequest } from "./sources-fixtures.js";

const AUTH = {
  from: "einkauf@example.org",
  authentication_results: ["mx.example.org; dmarc=pass header.from=example.org", "relay.example.net; spf=pass"],
};

function mailWithAuth(auth: unknown = AUTH): SourceRequest {
  const base = mailRequest();
  return SourceRequest.parse({ ...base, source: { ...(base.source as Record<string, unknown>), auth } });
}

function plainMail(): SourceRequest {
  return SourceRequest.parse(mailRequest());
}

let stores: Stores;
let db: Db;
const service = { feeder: "service:1", now: NOW };

beforeEach(() => {
  stores = openStores(tempDir());
  stores.scopes.create("acme");
  db = stores.scopes.open("acme");
});

afterEach(() => {
  closeStores(stores);
});

describe("SourceRequest auth", () => {
  it("accepts auth on mail only, with a lowercase From and 1 to 20 header values", () => {
    expect(SourceRequest.safeParse(mailRequest({ source: { ...(mailRequest().source as object), auth: AUTH } })).success).toBe(true);
    const jamie = jamieRequest();
    expect(SourceRequest.safeParse({ ...jamie, source: { ...(jamie.source as object), auth: AUTH } }).success).toBe(false);
    for (const auth of [
      { ...AUTH, from: "Einkauf@Example.org" },
      { ...AUTH, from: "no-at-sign" },
      { ...AUTH, authentication_results: [] },
      { ...AUTH, authentication_results: Array.from({ length: 21 }, () => "mx; none") },
      { ...AUTH, authentication_results: ["x".repeat(4001)] },
      { ...AUTH, extra: true },
    ]) {
      const base = mailRequest();
      expect(SourceRequest.safeParse({ ...base, source: { ...(base.source as object), auth } }).success).toBe(false);
    }
  });
});

describe("storeSource with auth", () => {
  it("stores the auth block with the source, header order kept", () => {
    expect(storeSource(db, mailWithAuth(), service)).toEqual({ ok: true, stored: { created: true, id: "mail:<abc@example.org>", version: 1 }, newVersion: null, foreignCopy: false });
    const row = db.prepare("SELECT from_address, authentication_results FROM source_auth WHERE source_id = ?").get("mail:<abc@example.org>");
    expect(row).toEqual({ from_address: AUTH.from, authentication_results: JSON.stringify(AUTH.authentication_results) });
  });

  it("stores no row without auth", () => {
    storeSource(db, plainMail(), service);
    expect(db.prepare("SELECT count(*) AS n FROM source_auth").get()).toEqual({ n: 0 });
  });

  it("answers an identical repeat with 200 and writes nothing", () => {
    storeSource(db, mailWithAuth(), service);
    expect(storeSource(db, mailWithAuth(), service)).toEqual({ ok: true, stored: { created: false, id: "mail:<abc@example.org>", version: 1 }, newVersion: null, foreignCopy: false });
    expect(db.prepare("SELECT count(*) AS n FROM source_auth").get()).toEqual({ n: 1 });
    storeSource(db, SourceRequest.parse({ ...mailRequest(), source: { ...(mailRequest().source as object), id: "mail:<b@example.org>" } }), service);
    expect(storeSource(db, SourceRequest.parse({ ...mailRequest(), source: { ...(mailRequest().source as object), id: "mail:<b@example.org>" } }), service).ok).toBe(true);
  });

  it.each([
    ["absent then present", plainMail(), mailWithAuth()],
    ["present then absent", mailWithAuth(), plainMail()],
    ["another From", mailWithAuth(), mailWithAuth({ ...AUTH, from: "chef@example.org" })],
    ["another header value", mailWithAuth(), mailWithAuth({ ...AUTH, authentication_results: ["mx.example.org; dmarc=fail header.from=example.org"] })],
    ["the headers reordered", mailWithAuth(), mailWithAuth({ ...AUTH, authentication_results: [...AUTH.authentication_results].reverse() })],
  ])("refuses a repeat with differing auth (%s) as auth-differs", (_name, first, second) => {
    storeSource(db, first, service);
    expect(storeSource(db, second, service)).toEqual({ ok: false, ref: "source/mail:<abc@example.org>", conflict: "auth-differs" });
    expect(db.prepare("SELECT count(*) AS n FROM source_auth").get()).toEqual({ n: first.source.kind === "mail" && first.source.auth ? 1 : 0 });
  });
});

describe("POST /v1/sources with auth", () => {
  it("answers 201, 200 for the identical repeat and 409 source-conflict for differing auth", async () => {
    const f = await accessApp();
    try {
      const token = newServiceToken();
      f.stores.ops.createGrant({ kind: "service", auth: "bearer", identity: bearerIdentity(token), scopes: ["acme"], rights: ["propose"], label: null });
      const post = (payload: unknown): Promise<Response> =>
        Promise.resolve(
          f.app.request("/v1/sources", {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify(payload),
          }),
        );
      const base = mailRequest();
      const withAuth = (auth: unknown): unknown => ({ ...base, source: { ...(base.source as object), auth } });
      expect((await post(withAuth(AUTH))).status).toBe(201);
      expect((await post(withAuth(AUTH))).status).toBe(200);
      const conflict = await post(withAuth({ ...AUTH, from: "chef@example.org" }));
      expect(conflict.status).toBe(409);
      expect(await body(conflict)).toEqual({ error: "source-conflict", message: SOURCE_CONFLICT_MESSAGE });
      expect(f.logs.filter((l) => l.includes('"event":"source-conflict"')).map((l) => (JSON.parse(l) as { reason: string }).reason)).toEqual(["auth-differs"]);
    } finally {
      f.close();
    }
  });
});
