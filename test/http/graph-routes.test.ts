import { afterEach, describe, expect, it } from "vitest";
import type { Right } from "../../src/db/ops-store.js";
import { accessApp, AUD, body, type AppFixture } from "./fixture.js";

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

interface Api {
  f: AppFixture;
  get(path: string): Response | Promise<Response>;
  post(path: string, payload: unknown): Response | Promise<Response>;
}

async function api(rights: Right[] = ["read", "propose"], config: Record<string, unknown> = { limits: { requests_per_minute: 1000 } }): Promise<Api> {
  const f = await accessApp(["acme", "beta"], { config });
  fixtures.push(f);
  f.person("anna@example.org", ["acme", "beta"], rights);
  const headers = { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.api }) };
  return {
    f,
    get: (path) => f.app.request(path, { headers }),
    post: (path, payload) =>
      f.app.request(path, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(payload) }),
  };
}

async function created(a: Api, payload: Record<string, unknown>): Promise<string> {
  const response = await a.post("/v1/entities", payload);
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(201);
  return ((await body(response)).entity as { id: string }).id;
}

async function refused(response: Response, status: number, code: string): Promise<Record<string, unknown>> {
  expect(response.status).toBe(status);
  const value = await body(response);
  expect(value.error).toBe(code);
  return value;
}

describe("graph HTTP routes (G8)", () => {
  it("maps every route to the graph function with path and next, created_by import, one log row each", async () => {
    const a = await api();
    const org = await created(a, { scope: "acme", type: "organisation", name: "Müller Holding", parent_id: null });
    const sales = await created(a, { scope: "acme", type: "department", name: "Vertrieb Nord", parent_id: org });
    const team = await created(a, { scope: "acme", type: "project", name: "Kampagne Herbst", parent_id: sales });
    const db = a.f.stores.scopes.open("acme");
    expect(db.prepare("SELECT created_by FROM entity WHERE id = ?").get(org)).toEqual({ created_by: "import" });

    const resolved = await body(await a.get("/v1/entities/resolve?scope=acme&q=Vetrieb%20Nord&type=department"));
    expect((resolved.candidates as { id: string; match: string }[])[0]).toMatchObject({ id: sales, match: "typo" });
    expect((resolved.path as { id: string }[]).map((p) => p.id)).toEqual([org, sales]);
    const top = await body(await a.get("/v1/entities?scope=acme"));
    expect((top.nodes as { id: string }[]).map((n) => n.id)).toEqual([org]);
    const tree = await body(await a.get(`/v1/entities/${org}/tree?depth=2`));
    expect((tree.nodes as { id: string }[]).map((n) => n.id)).toEqual([sales, team]);
    const path = await body(await a.get(`/v1/entities/${team}/path`));
    expect((path.path as { id: string }[]).map((p) => p.id)).toEqual([org, sales, team]);

    const move = await a.post(`/v1/entities/${team}/move`, { parent_id: org, reason: "runs for the whole company" });
    expect(move.status).toBe(200);
    expect((await body(move)).moved).toBe(true);
    const link = { scope: "acme", from_ref: `entity/${team}`, to_ref: `entity/${sales}`, type: "concerns", confidence: 0.6, reason: "the brief names the department" };
    expect((await a.post("/v1/links", link)).status).toBe(201);
    const again = await a.post("/v1/links", link);
    expect(again.status).toBe(200);
    expect((await body(again)).created).toBe(false);
    const links = await body(await a.get(`/v1/links?scope=acme&ref=entity/${sales}`));
    expect((links.links as unknown[]).length).toBe(1);
    const grouped = await body(await a.get(`/v1/links?scope=acme&ref=entity/${org}&grouped=true`));
    expect(Array.isArray(grouped.groups)).toBe(true);
    for (const answer of [resolved, top, tree, path, links, grouped]) expect((answer.next as unknown[]).length).toBeLessThanOrEqual(3);

    const rows = db.prepare("SELECT channel, operation, outcome FROM search_log ORDER BY rowid").all() as { channel: string }[];
    expect(rows).toHaveLength(12);
    expect(rows.every((r) => r.channel === "api")).toBe(true);
  });

  it("answers the graph codes with the HTTP status of §8 and the remedy", async () => {
    const a = await api();
    const org = await created(a, { scope: "acme", type: "organisation", name: "Müller Holding", parent_id: null });
    const sales = await created(a, { scope: "acme", type: "department", name: "Vertrieb Nord", parent_id: org });
    const beta = await created(a, { scope: "beta", type: "department", name: "Einkauf", parent_id: null });
    const dup = await refused(await a.post("/v1/entities", { scope: "acme", type: "department", name: "Vetrieb Nord", parent_id: org }), 409, "duplicate-candidate");
    expect(typeof dup.remedy).toBe("string");
    expect((dup.candidates as unknown[]).length).toBe(1);
    await refused(await a.post("/v1/entities", { scope: "acme", type: "department", name: "Lager", parent_id: org, force: true }), 400, "reason-missing");
    await refused(await a.post(`/v1/entities/${org}/move`, { parent_id: sales, reason: "a cycle" }), 409, "cycle");
    await refused(await a.post("/v1/entities", { scope: "acme", type: "department", name: "Lager", parent_id: beta }), 422, "scope-mismatch");
    await refused(await a.get(`/v1/entities/${org}/tree?depth=4`), 400, "depth-limit");
    await refused(await a.get("/v1/entities/acme-e0999/path"), 404, "not-found");
    await refused(
      await a.post("/v1/links", { scope: "acme", from_ref: `entity/${sales}`, to_ref: "entity/acme-e0999", type: "concerns", confidence: 0.5, reason: "no such entity" }),
      422,
      "reference-unknown",
    );
    await refused(await a.post("/v1/entities", { scope: "acme", type: "Bad Type", name: "x", parent_id: null }), 400, "validation-failed");
    await refused(await a.get("/v1/entities/not-an-id/path"), 400, "validation-failed");
    for (const page of ["10001", "1.5", "0", "1e9"]) {
      await refused(await a.get(`/v1/entities?scope=acme&page=${page}`), 400, "validation-failed");
      await refused(await a.get(`/v1/entities/${org}/tree?page=${page}`), 400, "validation-failed");
      await refused(await a.get(`/v1/links?scope=acme&ref=entity/${org}&page=${page}`), 400, "validation-failed");
    }
    expect((await a.get(`/v1/links?scope=acme&ref=entity/${org}&page=10000`)).status).toBe(200);
    await refused(await a.get("/v1/entities/gamma-e0001/path"), 403, "scope-not-allowed");
    await refused(await a.get("/v1/entities?scope=gamma"), 403, "scope-not-allowed");
    const outcomes = a.f.stores.scopes.open("acme").prepare("SELECT outcome FROM search_log WHERE outcome >= 400 ORDER BY rowid").all();
    expect(outcomes).toEqual([{ outcome: 409 }, { outcome: 400 }, { outcome: 409 }, { outcome: 422 }, { outcome: 400 }, { outcome: 404 }, { outcome: 422 }]);
  });

  it("applies the scope check, authentication and the request limit", async () => {
    const proposeOnly = await api(["propose"]);
    await refused(await proposeOnly.get("/v1/entities/resolve?scope=acme&q=Vertrieb"), 403, "channel-not-allowed");
    expect((await proposeOnly.f.app.request("/v1/entities?scope=acme")).status).toBe(401);
    const limited = await api(["read", "propose"], { limits: { requests_per_minute: 2 } });
    expect((await limited.get("/v1/entities?scope=acme")).status).toBe(200);
    expect((await limited.get("/v1/entities?scope=acme")).status).toBe(200);
    await refused(await limited.get("/v1/entities?scope=acme"), 429, "rate-limited");
  });
});
