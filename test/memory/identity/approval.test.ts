import { afterEach, describe, expect, it } from "vitest";
import { csrfToken } from "../../../src/auth/csrf.js";
import { MergeRecord } from "../../../src/contracts/identity.js";
import type { Db } from "../../../src/db/connection.js";
import { accessApp, AUD, PUBLIC_URL, type AppFixture } from "../../http/fixture.js";
import { serviceBearer } from "../../http/proposal-fixtures.js";
import { seedAt } from "./support.js";

const ANNA = "anna@example.org";
const A = "acme-e0001";
const B = "acme-e0002";
const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

interface Setup {
  f: AppFixture;
  db: Db;
  csrf: string;
  get(path: string): Promise<Response>;
  form(path: string, fields: [string, string][], headers?: Record<string, string>): Promise<Response>;
  json(path: string, payload: unknown): Promise<Response>;
}

async function setup(rights: ("read" | "decide" | "propose")[] = ["read", "decide"]): Promise<Setup> {
  const f = await accessApp();
  fixtures.push(f);
  f.person(ANNA, ["acme"], rights);
  const jwt = await f.sign({ email: ANNA }, { aud: AUD.approval });
  const csrf = csrfToken(String(f.env.GROUNDNOTE_SESSION_SECRET), ANNA);
  const db = f.stores.scopes.open("acme");
  seedAt(db, `entity/${A}`, "Anna Beispiel", "person");
  seedAt(db, `entity/${B}`, "Anna B.", "person");
  const auth = { "cf-access-jwt-assertion": jwt, origin: PUBLIC_URL };
  return {
    f,
    db,
    csrf,
    get: async (path) => f.app.request(path, { headers: { "cf-access-jwt-assertion": jwt } }),
    form: async (path, fields, headers = {}) =>
      f.app.request(path, { method: "POST", headers: { ...auth, "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields).toString() }),
    json: async (path, payload) => f.app.request(path, { method: "POST", headers: { ...auth, "content-type": "application/json", csrf }, body: JSON.stringify(payload) }),
  };
}

const status = (s: Setup, id: string) => (s.db.prepare("SELECT status FROM entity_current WHERE id = ?").get(id) as { status: string }).status;

describe("the approval page Same entity", () => {
  it("merges over the form, shows the merge, splits it again", async () => {
    const s = await setup();
    const merged = await s.form("/approval/identity/merge", [["csrf", s.csrf], ["pair", `${B}>${A}`], ["reason", "the same person in two channels"]]);
    expect(merged.status).toBe(303);
    expect(merged.headers.get("location")).toBe("/approval/identity?scope=acme&done=merge&n=1");
    expect(status(s, B)).toBe("archived");
    const page = await (await s.get("/approval/identity?scope=acme&done=merge&n=1")).text();
    expect(page).toContain("Merged 1.");
    expect(page).toContain("the same person in two channels");
    expect(page).toContain(`name="from" value="${B}"`);
    const split = await s.form("/approval/identity/split", [["csrf", s.csrf], ["from", B], ["reason", "two people after all"]]);
    expect(split.headers.get("location")).toBe("/approval/identity?scope=acme&done=split");
    expect(status(s, B)).toBe("active");
    expect(await (await s.get("/approval/identity?scope=acme")).text()).toContain("Split again");
  });

  it("answers JSON with the record, and refuses a pair across scopes or a batch that fails as a whole", async () => {
    const s = await setup();
    const ok = await s.json("/approval/identity/merge", { pairs: [`${B}>${A}`], reason: "same" });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { merges: { record: unknown }[] };
    expect(MergeRecord.parse(body.merges[0]?.record)).toMatchObject({ from: `entity/${B}`, into: `entity/${A}`, by: expect.any(String) as unknown });
    expect((await s.json("/approval/identity/merge", { pairs: [`${B}>other-e0001`], reason: "x" })).status).toBe(400);
    const again = await s.json("/approval/identity/merge", { pairs: [`${B}>${A}`], reason: "again" });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: "archived" });
  });

  it("a reason over 1000 characters or of blanks is a 400, not an error of the store", async () => {
    const s = await setup();
    expect((await s.json("/approval/identity/merge", { pairs: [`${B}>${A}`], reason: "x".repeat(1001) })).status).toBe(400);
    expect((await s.json("/approval/identity/merge", { pairs: [`${B}>${A}`], reason: "   " })).status).toBe(400);
    expect(status(s, B)).toBe("active");
  });

  it("a refused form names the reason on the page and changes nothing", async () => {
    const s = await setup();
    const refused = await s.form("/approval/identity/merge", [["csrf", s.csrf], ["pair", `${A}>${A}`], ["reason", "x"]]);
    expect(refused.headers.get("location")).toBe("/approval/identity?scope=acme&error=same-entity");
    expect(await (await s.get("/approval/identity?scope=acme&error=same-entity")).text()).toContain("cannot be merged into itself");
  });

  it("without the CSRF token, from another origin or without decide nothing is merged", async () => {
    const s = await setup();
    expect((await s.form("/approval/identity/merge", [["pair", `${B}>${A}`], ["reason", "x"]])).status).toBe(403);
    expect((await s.form("/approval/identity/merge", [["csrf", s.csrf], ["pair", `${B}>${A}`], ["reason", "x"]], { origin: "https://evil.example" })).status).toBe(403);
    const reader = await setup(["read", "propose"]);
    expect((await reader.form("/approval/identity/merge", [["csrf", reader.csrf], ["pair", `${B}>${A}`], ["reason", "x"]])).status).toBe(403);
    expect(status(s, B)).toBe("active");
    expect(status(reader, B)).toBe("active");
  });

  it("a service bearer cannot reach it: the approval channel is for persons, and a service never holds decide", async () => {
    const s = await setup();
    const service = serviceBearer(s.f, ["acme"], ["read", "propose"]);
    const response = await s.f.app.request("/approval/identity/merge", {
      method: "POST",
      headers: { authorization: `Bearer ${service.token}`, origin: PUBLIC_URL, csrf: s.csrf, "content-type": "application/json" },
      body: JSON.stringify({ pairs: [`${B}>${A}`], reason: "x" }),
    });
    expect([401, 403]).toContain(response.status);
    expect(status(s, B)).toBe("active");
  });
});
