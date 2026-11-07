import { afterEach, describe, expect, it } from "vitest";
import { csrfToken } from "../../src/auth/csrf.js";
import type { Right } from "../../src/db/ops-store.js";
import { rejectedSimilar } from "../../src/decision/rejected-similar.js";
import { formToDecision } from "../../src/http/routes/decision.js";
import { accessApp, AUD, body, CHALLENGE, PUBLIC_URL, type AppFixture } from "./fixture.js";
import { postProposal, proposalBody, serviceBearer, storeSources } from "./proposal-fixtures.js";

const ANNA = "anna@example.org";
const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

interface Setup {
  f: AppFixture;
  propose(overrides?: Record<string, unknown>): Promise<string>;
  decide(id: string, payload: unknown, headers?: Record<string, string>): Promise<Response>;
  jwt: string;
  csrf: string;
}

async function setup(rights: Right[] = ["read", "decide"]): Promise<Setup> {
  const f = await accessApp();
  fixtures.push(f);
  storeSources(f);
  const { token } = serviceBearer(f);
  const grant = f.person(ANNA, ["acme"], rights);
  const jwt = await f.sign({ email: ANNA }, { aud: AUD.approval });
  const csrf = csrfToken(String(f.env.GROUNDNOTE_SESSION_SECRET), ANNA);
  expect(grant.id).toMatch(/^person:/);
  return {
    f,
    jwt,
    csrf,
    propose: async (overrides = {}) => {
      const response = await postProposal(f, token, proposalBody(overrides));
      expect(response.status).toBe(201);
      return String((await body(response)).ref).replace(/^rule\/(.+)@\d+$/, "$1");
    },
    decide: async (id, payload, headers = {}) =>
      f.app.request(`/v1/rules/${id}/decision`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": jwt,
          "content-type": "application/json",
          origin: PUBLIC_URL,
          csrf,
          ...headers,
        },
        body: JSON.stringify(payload),
      }),
  };
}

type Row = Record<string, unknown>;
const db = (f: AppFixture) => f.stores.scopes.open("acme");
const currentOf = (f: AppFixture, id: string): Row =>
  db(f).prepare("SELECT * FROM current_version WHERE rule_id = ?").get(id) as Row;
const ftsCount = (f: AppFixture, table: string): number =>
  (db(f).prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("POST /v1/rules/:id/decision", () => {
  it("confirms without change and writes version, decision, FTS and log in one go", async () => {
    const s = await setup();
    const id = await s.propose();
    const response = await s.decide(id, { decision: "confirm", version: 1 });
    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({ ref: "rule/acme-0001@2", status: "confirmed" });
    expect(currentOf(s.f, id)).toMatchObject({ version: 2, status: "confirmed", reason: "confirmed", changed_by: "person:2" });
    expect(db(s.f).prepare("SELECT * FROM decision").all()).toEqual([
      expect.objectContaining({ rule_id: id, version: 1, kind: "confirm", decided_by: "person:2", decided_by_identity: ANNA, reason: null, new_version: 2 }),
    ]);
    expect(s.f.stores.ops.getBackupState("acme")?.versionCount).toBe(2);
    expect(db(s.f).prepare("SELECT operation, outcome, refs FROM search_log WHERE operation = 'decide'").all()).toEqual([
      { operation: "decide", outcome: 200, refs: '["rule/acme-0001@2"]' },
    ]);
  });

  it("confirms with a change and reindexes the rule", async () => {
    const s = await setup();
    const id = await s.propose();
    const change = { statement: "Always check the delivery time for black hooks.", keywords: ["haken", "tiefschwarz"], speaker: null };
    const response = await s.decide(id, { decision: "confirm", version: 1, change, reason: "clearer wording" });
    expect(response.status).toBe(200);
    expect(currentOf(s.f, id)).toMatchObject({
      statement: change.statement,
      keywords: '["haken","tiefschwarz"]',
      speaker: null,
      reason: "clearer wording",
      quote: "bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen",
    });
    expect(db(s.f).prepare("SELECT count(*) AS n FROM rule_fts WHERE rule_fts MATCH 'tiefschwarz'").get()).toEqual({ n: 1 });
  });

  it.each(["quote", "source", "timestamp_s", "source_link", "link"])("refuses change.%s with 400 source-immutable first", async (field) => {
    const s = await setup();
    const id = await s.propose();
    const response = await s.decide(id, { decision: "confirm", version: 99, change: { [field]: "x" }, extra: true });
    expect(response.status).toBe(400);
    expect(await body(response)).toEqual({ error: "source-immutable" });
  });

  it("refuses reject and revoke without a non-blank reason", async () => {
    const s = await setup();
    const id = await s.propose();
    for (const payload of [
      { decision: "reject", version: 1 },
      { decision: "reject", version: 1, reason: "   " },
      { decision: "revoke", version: 1, valid_until: "2026-12-31" },
    ]) {
      const response = await s.decide(id, payload);
      expect(response.status).toBe(400);
      expect(await body(response)).toEqual({ error: "reason-missing" });
    }
    const invalid = await s.decide(id, { decision: "confirm", version: "1" });
    expect(invalid.status).toBe(400);
    expect((await body(invalid)).error).toBe("validation-failed");
  });

  it("answers 409 version-outdated with the current ref", async () => {
    const s = await setup();
    const id = await s.propose();
    const response = await s.decide(id, { decision: "confirm", version: 2 });
    expect(response.status).toBe(409);
    expect(await body(response)).toEqual({ error: "version-outdated", current: "rule/acme-0001@1" });
    expect(db(s.f).prepare("SELECT outcome FROM search_log WHERE operation = 'decide'").all()).toEqual([{ outcome: 409 }]);
  });

  it("rejects: out of rule_fts, into rejected_fts, terminal", async () => {
    const s = await setup();
    const id = await s.propose();
    expect(ftsCount(s.f, "rule_fts")).toBe(1);
    const response = await s.decide(id, { decision: "reject", version: 1, reason: "not a rule" });
    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({ ref: "rule/acme-0001@2", status: "rejected" });
    expect(ftsCount(s.f, "rule_fts")).toBe(0);
    expect(db(s.f).prepare("SELECT rowid, statement FROM rejected_fts").all()).toEqual([
      { rowid: 1, statement: "Ask for the delivery time before ordering black hooks." },
    ]);
    const again = await s.decide(id, { decision: "confirm", version: 2 });
    expect(again.status).toBe(409);
    expect(await body(again)).toEqual({ error: "already-decided", current: "rule/acme-0001@2" });

    const similar = await s.propose({ statement: "Check delivery time of black hooks before ordering." });
    expect(rejectedSimilar(db(s.f), { id: similar, statement: "Check delivery time of black hooks before ordering.", keywords: ["haken"] }, { synonyms: [], languages: ["de", "en"] })).toEqual([
      { ref: "rule/acme-0001@2", statement: "Ask for the delivery time before ordering black hooks.", reason: "not a rule" },
    ]);
  });

  it("refuses confirm and reject on a confirmed rule, revoke and review on a proposal", async () => {
    const s = await setup();
    const id = await s.propose();
    for (const payload of [{ decision: "revoke", version: 1, reason: "old", valid_until: "2026-12-31" }, { decision: "review", version: 1 }]) {
      const response = await s.decide(id, payload);
      expect(response.status).toBe(400);
      expect((await body(response)).error).toBe("validation-failed");
    }
    expect((await s.decide(id, { decision: "confirm", version: 1 })).status).toBe(200);
    for (const payload of [{ decision: "confirm", version: 2 }, { decision: "reject", version: 2, reason: "no" }]) {
      const response = await s.decide(id, payload);
      expect(response.status).toBe(409);
      expect(await body(response)).toEqual({ error: "already-decided", current: "rule/acme-0001@2" });
    }
  });

  it("revokes a confirmed rule with valid_until", async () => {
    const s = await setup();
    const id = await s.propose();
    await s.decide(id, { decision: "confirm", version: 1 });
    const early = await s.decide(id, { decision: "revoke", version: 2, reason: "ended", valid_until: "2026-01-01" });
    expect(early.status).toBe(400);
    const response = await s.decide(id, { decision: "revoke", version: 2, reason: "ended", valid_until: "2026-10-31" });
    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({ ref: "rule/acme-0001@3", status: "superseded" });
    expect(currentOf(s.f, id)).toMatchObject({ status: "superseded", valid_until: "2026-10-31", superseded_by: null, reason: "ended" });
  });

  it("reviews without a new version, or with one when the keywords change", async () => {
    const s = await setup();
    const id = await s.propose();
    await s.decide(id, { decision: "confirm", version: 1 });
    const plain = await s.decide(id, { decision: "review", version: 2 });
    expect(await body(plain)).toEqual({ ref: "rule/acme-0001@2", status: "confirmed" });
    const same = await s.decide(id, { decision: "review", version: 2, change: { keywords: ["haken", "lieferzeit"] } });
    expect(await body(same)).toEqual({ ref: "rule/acme-0001@2", status: "confirmed" });
    const changed = await s.decide(id, { decision: "review", version: 2, change: { keywords: ["haken", "ral 9005"] } });
    expect(await body(changed)).toEqual({ ref: "rule/acme-0001@3", status: "confirmed" });
    expect(db(s.f).prepare("SELECT kind, version, new_version FROM decision ORDER BY id").all()).toEqual([
      { kind: "confirm", version: 1, new_version: 2 },
      { kind: "review", version: 2, new_version: null },
      { kind: "review", version: 2, new_version: null },
      { kind: "review", version: 2, new_version: 3 },
    ]);
  });

  it("supersedes in one transaction; a second successor gets 409 predecessor-not-confirmed", async () => {
    const s = await setup();
    const x = await s.propose();
    await s.decide(x, { decision: "confirm", version: 1 });
    const a = await s.propose({ supersedes: x, valid_from: "2026-04-01", statement: "Successor A about black hooks." });
    const b = await s.propose({ supersedes: x, valid_from: "2026-05-01", statement: "Successor B about black hooks." });

    const first = await s.decide(a, { decision: "confirm", version: 1 });
    expect(await body(first)).toEqual({ ref: "rule/acme-0002@2", status: "confirmed" });
    expect(currentOf(s.f, x)).toMatchObject({
      version: 3,
      status: "superseded",
      valid_until: "2026-04-01",
      superseded_by: a,
      reason: "superseded by rule/acme-0002@2",
    });
    expect(db(s.f).prepare("SELECT refs FROM search_log WHERE operation = 'decide' ORDER BY rowid DESC LIMIT 1").get()).toEqual({
      refs: '["rule/acme-0002@2","rule/acme-0001@3"]',
    });

    const second = await s.decide(b, { decision: "confirm", version: 1 });
    expect(second.status).toBe(409);
    expect(await body(second)).toEqual({ error: "predecessor-not-confirmed", current: "rule/acme-0001@3" });
    expect(currentOf(s.f, b)).toMatchObject({ version: 1, status: "proposed" });
    expect(db(s.f).prepare("SELECT count(*) AS n FROM decision").get()).toEqual({ n: 2 });
  });

  it("refuses a predecessor that starts later and an unknown one", async () => {
    const s = await setup();
    const x = await s.propose({ valid_from: "2026-06-01" });
    await s.decide(x, { decision: "confirm", version: 1 });
    const a = await s.propose({ supersedes: x, valid_from: "2026-06-01" });
    const late = await s.decide(a, { decision: "confirm", version: 1, change: { valid_from: "2026-05-01" } });
    expect(late.status).toBe(400);
    const unknown = await s.decide(a, { decision: "confirm", version: 1, change: { supersedes: "acme-0042" } });
    expect(unknown.status).toBe(422);
    expect(await body(unknown)).toEqual({ error: "reference-unknown" });
    const foreign = await s.decide(a, { decision: "confirm", version: 1, change: { supersedes: "beta-0001" } });
    expect(foreign.status).toBe(403);
  });

  it("returns 404 for an unknown rule", async () => {
    const s = await setup();
    const response = await s.decide("acme-0042", { decision: "confirm", version: 1 });
    expect(response.status).toBe(404);
    expect(await body(response)).toEqual({ error: "not-found" });
  });

  it("accepts form bodies and redirects to the approval page", async () => {
    const s = await setup();
    const id = await s.propose();
    const form = new URLSearchParams([
      ["decision", "confirm"],
      ["version", "1"],
      ["reason", ""],
      ["change.keywords", "haken"],
      ["change.keywords", "ral 9005"],
      ["change.statement", ""],
      ["csrf", s.csrf],
    ]);
    const response = await s.f.app.request(`/v1/rules/${id}/decision`, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": s.jwt, "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL },
      body: form.toString(),
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`/approval/rules/${id}?done=confirm`);
    expect(currentOf(s.f, id)).toMatchObject({ status: "confirmed", keywords: '["haken","ral 9005"]', reason: "confirmed" });
  });

  it("answers a form body that does not parse with the 400 page and decides nothing", async () => {
    const s = await setup();
    const id = await s.propose();
    const response = await s.f.app.request(`/v1/rules/${id}/decision`, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": s.jwt, "content-type": "multipart/form-data; boundary=x", origin: PUBLIC_URL },
      body: "--x\r\n\r\n--x--",
    });
    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toMatch(/^text\/html/);
    expect(await response.text()).toContain("Error 400: validation-failed");
    expect(currentOf(s.f, id)).toMatchObject({ status: "proposed" });
  });

  it.each([
    ["missing token", { csrf: "" }],
    ["wrong token", { csrf: csrfToken("other-secret-other-secret-other-secret", ANNA) }],
    ["cross-origin", { origin: "https://evil.example" }],
    ["no origin and no fetch metadata", { origin: "" }],
  ])("refuses %s with 403 csrf-failed", async (_label, override) => {
    const s = await setup();
    const id = await s.propose();
    const headers: Record<string, string> = {
      "cf-access-jwt-assertion": s.jwt,
      "content-type": "application/json",
      origin: PUBLIC_URL,
      csrf: s.csrf,
      ...override,
    };
    for (const [name, value] of Object.entries(headers)) if (value === "") Reflect.deleteProperty(headers, name);
    const response = await s.f.app.request(`/v1/rules/${id}/decision`, {
      method: "POST",
      headers,
      body: JSON.stringify({ decision: "confirm", version: 1 }),
    });
    expect(response.status).toBe(403);
    expect(await body(response)).toEqual({ error: "csrf-failed" });
    expect(currentOf(s.f, id)).toMatchObject({ version: 1, status: "proposed" });
  });

  it("accepts Sec-Fetch-Site same-origin without Origin", async () => {
    const s = await setup();
    const id = await s.propose();
    const response = await s.f.app.request(`/v1/rules/${id}/decision`, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": s.jwt, "content-type": "application/json", "sec-fetch-site": "same-origin", csrf: s.csrf },
      body: JSON.stringify({ decision: "confirm", version: 1 }),
    });
    expect(response.status).toBe(200);
  });

  it("rejects an MCP-audience JWT with 401", async () => {
    const s = await setup();
    const id = await s.propose();
    const mcpJwt = await s.f.sign({ email: ANNA }, { aud: AUD.mcp });
    const response = await s.decide(id, { decision: "confirm", version: 1 }, { "cf-access-jwt-assertion": mcpJwt });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(CHALLENGE);
  });

  it("refuses service identities and persons without the decide right", async () => {
    const s = await setup();
    const id = await s.propose();
    s.f.service("ci-bot", ["acme"], ["read", "propose"]);
    const serviceJwt = await s.f.sign({ common_name: "ci-bot" }, { aud: AUD.approval });
    const service = await s.decide(id, { decision: "confirm", version: 1 }, { "cf-access-jwt-assertion": serviceJwt });
    expect(service.status).toBe(403);
    expect(await body(service)).toEqual({ error: "channel-not-allowed" });

    s.f.person("reader@example.org", ["acme"], ["read"]);
    const readerJwt = await s.f.sign({ email: "reader@example.org" }, { aud: AUD.approval });
    const reader = await s.decide(id, { decision: "confirm", version: 1 }, {
      "cf-access-jwt-assertion": readerJwt,
      csrf: csrfToken(String(s.f.env.GROUNDNOTE_SESSION_SECRET), "reader@example.org"),
    });
    expect(reader.status).toBe(403);
    expect(await body(reader)).toEqual({ error: "channel-not-allowed" });
  });
});

describe("formToDecision", () => {
  it("nests change fields, numbers the version and drops empty values", () => {
    expect(formToDecision({ decision: "reject", version: "3", reason: "", csrf: "t", "change.quote": "x" })).toEqual({
      body: { decision: "reject", version: 3, change: { quote: "x" } },
      csrf: "t",
    });
    expect(formToDecision({ decision: "confirm", version: "1a" }).body).toEqual({ decision: "confirm", version: "1a" });
  });
});
