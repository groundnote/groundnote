import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../../src/db/connection.js";
import { decide } from "../../../src/decision/decide.js";
import { DEFAULT_OPTIONS } from "../../../src/search/lexical/options.js";
import { runCli } from "../../../src/ops/cli-run.js";
import { callTool, mcpClient, structured } from "../../e2e/stack.js";
import { accessApp, AUD, body, PUBLIC_URL, type AppFixture } from "../../http/fixture.js";
import { postProposal, proposalBody, serviceBearer, storeSources } from "../../http/proposal-fixtures.js";
import { NOW } from "../../support/db.js";
import { DECIDE_STRUCTURE } from "../../memory/identity/support.js";

const fixtures: AppFixture[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const f of fixtures.splice(0)) f.close();
});

const REMEDY = "A person confirmed or reviewed this rule; only a person can revoke it on the approval page.";

interface Setup {
  f: AppFixture;
  token: string;
  grant: string;
  db: Db;
}

/** Scope `acme` in mode A with the jamie and mail sources; one neutral proposal adopted as rule/acme-0001@2. */
async function adopted(mode = "autonomous"): Promise<Setup> {
  const f = await accessApp(["acme", "beta"], { config: { approval: { mode }, limits: { requests_per_minute: 1000 } } });
  fixtures.push(f);
  storeSources(f);
  const { token, grant } = serviceBearer(f);
  const response = await postProposal(f, token, proposalBody());
  expect(response.status).toBe(201);
  expect(await body(response)).toMatchObject({ ref: mode === "manual" ? "rule/acme-0001@1" : "rule/acme-0001@2", adoption: mode === "manual" ? "review" : "auto" });
  return { f, token, grant, db: f.stores.scopes.open("acme") };
}

function postRetract(f: AppFixture, token: string, id: string, payload: unknown): Promise<Response> {
  return Promise.resolve(
    f.app.request(`/v1/rules/${id}/retract`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
  );
}

async function searchRefs(f: AppFixture, token: string, asOf: string | null = null): Promise<string[]> {
  const response = await f.app.request("/v1/search", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ scopes: ["acme"], text: "Lieferzeit schwarze Haken", as_of: asOf }),
  });
  expect(response.status).toBe(200);
  const answer = (await body(response)) as { bundles: { head: { ref: string } }[] };
  return answer.bundles.map((b) => b.head.ref);
}

function personDecision(db: Db, request: Parameters<typeof decide>[2]): void {
  const result = decide(db, "acme-0001", request, { grantId: "person:1", identity: "anna@example.org", now: NOW, lexical: DEFAULT_OPTIONS, structure: DECIDE_STRUCTURE });
  expect(result.ok).toBe(true);
}

describe("retract (docs/approval-modes.md §8)", () => {
  it("retracts with history: v1 proposed, v2 confirmed auto, v3 superseded; gone from search, as_of keeps the window", async () => {
    const { f, token, grant, db } = await adopted();
    expect(await searchRefs(f, token)).toEqual(["rule/acme-0001@2"]);

    const response = await postRetract(f, token, "acme-0001", { version: 2, reason: "The person says this was a joke." });
    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({ ref: "rule/acme-0001@3", status: "superseded", valid_until: "2026-11-05" });

    expect(db.prepare("SELECT version, status, valid_until, superseded_by, reason, changed_by FROM rule_version ORDER BY version").all()).toEqual([
      { version: 1, status: "proposed", valid_until: null, superseded_by: null, reason: "proposed via api", changed_by: grant },
      { version: 2, status: "confirmed", valid_until: null, superseded_by: null, reason: "auto-adopted by policy@r17 (autonomous)", changed_by: "policy@r17" },
      { version: 3, status: "superseded", valid_until: "2026-11-05", superseded_by: null, reason: "The person says this was a joke.", changed_by: grant },
    ]);
    expect(db.prepare("SELECT kind, origin, decided_by, decided_by_identity, version, new_version, mode, reason FROM decision ORDER BY id").all()).toEqual([
      { kind: "confirm", origin: "auto", decided_by: "policy@r17", decided_by_identity: null, version: 1, new_version: 2, mode: "autonomous", reason: null },
      { kind: "retract", origin: "grant", decided_by: grant, decided_by_identity: null, version: 2, new_version: 3, mode: null, reason: "The person says this was a joke." },
    ]);
    expect(db.prepare("SELECT operation, outcome, refs FROM search_log WHERE operation = 'retract'").all()).toEqual([
      { operation: "retract", outcome: 200, refs: '["rule/acme-0001@3"]' },
    ]);

    expect(await searchRefs(f, token)).toEqual([]);
    expect(await searchRefs(f, token, "2026-06-01")).toEqual(["rule/acme-0001@3"]);
    expect(await searchRefs(f, token, "2026-03-11")).toEqual([]);
  });

  it("answers 409 already-decided on a second retract and does not refill the daily limit", async () => {
    const { f, token, db } = await adopted();
    expect((await postRetract(f, token, "acme-0001", { version: 2, reason: "wrong" })).status).toBe(200);
    const again = await postRetract(f, token, "acme-0001", { version: 3, reason: "wrong" });
    expect(again.status).toBe(409);
    expect(await body(again)).toEqual({ error: "already-decided", current: "rule/acme-0001@3" });
    expect((db.prepare("SELECT count(*) AS n FROM decision WHERE origin = 'auto'").get() as { n: number }).n).toBe(1);
  });

  it("refuses a person-confirmed rule with 409 not-auto-adopted and the remedy", async () => {
    const { f, token, db } = await adopted("manual");
    personDecision(db, { decision: "confirm", version: 1 });
    const response = await postRetract(f, token, "acme-0001", { version: 2, reason: "wrong" });
    expect(response.status).toBe(409);
    expect(await body(response)).toEqual({ error: "not-auto-adopted", current: "rule/acme-0001@2", remedy: REMEDY });
    expect((db.prepare("SELECT count(*) AS n FROM rule_version").get() as { n: number }).n).toBe(2);
  });

  it("refuses an adopted rule a person reviewed afterwards with 409 not-auto-adopted (D85)", async () => {
    const { f, token, db } = await adopted();
    personDecision(db, { decision: "review", version: 2 });
    const response = await postRetract(f, token, "acme-0001", { version: 2, reason: "wrong" });
    expect(response.status).toBe(409);
    expect(await body(response)).toMatchObject({ error: "not-auto-adopted", current: "rule/acme-0001@2" });
  });

  it("refuses a proposal with 409 not-auto-adopted", async () => {
    const { f, token } = await adopted("manual");
    const response = await postRetract(f, token, "acme-0001", { version: 1, reason: "wrong" });
    expect(response.status).toBe(409);
    expect(await body(response)).toMatchObject({ error: "not-auto-adopted", current: "rule/acme-0001@1" });
  });

  it("refuses an outdated version with 409 version-outdated", async () => {
    const { f, token } = await adopted();
    const response = await postRetract(f, token, "acme-0001", { version: 1, reason: "wrong" });
    expect(response.status).toBe(409);
    expect(await body(response)).toEqual({ error: "version-outdated", current: "rule/acme-0001@2" });
  });

  it("checks reason-missing before the schema, then validation-failed, then not-found", async () => {
    const { f, token } = await adopted();
    for (const reason of ["", "   ", undefined]) {
      const response = await postRetract(f, token, "acme-0001", { version: "x", reason });
      expect(response.status).toBe(400);
      expect(await body(response)).toEqual({ error: "reason-missing" });
    }
    const invalid = await postRetract(f, token, "acme-0001", { version: 0, reason: "wrong" });
    expect(invalid.status).toBe(400);
    expect((await body(invalid)).error).toBe("validation-failed");
    const extra = await postRetract(f, token, "acme-0001", { version: 2, reason: "wrong", valid_until: "2026-11-05" });
    expect((await body(extra)).error).toBe("validation-failed");
    const unknown = await postRetract(f, token, "acme-0099", { version: 1, reason: "wrong" });
    expect(unknown.status).toBe(404);
    expect(await body(unknown)).toEqual({ error: "not-found" });
  });

  it("refuses the reserved reason discard-policy: with 400 validation-failed on the API and on MCP, and stores nothing (#432 R9)", async () => {
    const { f, token, db } = await adopted();
    for (const reason of ["discard-policy:1", "  discard-policy:7"]) {
      const response = await postRetract(f, token, "acme-0001", { version: 2, reason });
      expect(response.status, reason).toBe(400);
      expect((await body(response)).error, reason).toBe("validation-failed");
    }
    f.person("anna@example.org", ["acme"], ["read", "propose"]);
    const mcp = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.mcp }) });
    clients.push(mcp);
    const result = await callTool(mcp, "rule_retract", { ref: "rule/acme-0001@2", reason: "discard-policy:1" });
    expect(result.isError).toBe(true);
    expect(structured(result)).toMatchObject({ error: "validation-failed" });
    expect(db.prepare("SELECT count(*) AS n FROM decision WHERE kind = 'retract'").get()).toEqual({ n: 0 });
  });

  it("refuses a grant without propose", async () => {
    const { f } = await adopted();
    const reader = serviceBearer(f, ["acme"], ["read"]);
    const response = await postRetract(f, reader.token, "acme-0001", { version: 2, reason: "wrong" });
    expect(response.status).toBe(403);
  });

  it("retracts via MCP rule_retract with the person's identity; refuses a ref without @n", async () => {
    const { f, db } = await adopted();
    const person = f.person("anna@example.org", ["acme"], ["read", "propose"]);
    const mcp = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.mcp }) });
    clients.push(mcp);

    const bare = await callTool(mcp, "rule_retract", { ref: "rule/acme-0001", reason: "wrong" });
    expect(bare.isError).toBe(true);
    const blank = await callTool(mcp, "rule_retract", { ref: "rule/acme-0001@2", reason: "  " });
    expect(structured(blank)).toEqual({ error: "reason-missing" });
    const outdated = await callTool(mcp, "rule_retract", { ref: "rule/acme-0001@1", reason: "wrong" });
    expect(structured(outdated)).toEqual({ error: "version-outdated", current: "rule/acme-0001@2" });

    const result = await callTool(mcp, "rule_retract", { ref: "rule/acme-0001@2", reason: "The person says this was a joke." });
    expect(result.isError).not.toBe(true);
    expect(structured(result)).toEqual({ ref: "rule/acme-0001@3", status: "superseded", valid_until: "2026-11-05", signals: [] });
    expect(db.prepare("SELECT decided_by, decided_by_identity FROM decision WHERE kind = 'retract'").get()).toEqual({
      decided_by: person.id,
      decided_by_identity: "anna@example.org",
    });

    const read = structured(await callTool(mcp, "read_rule", { ref: "rule/acme-0001" }));
    expect((read.versions as { status: string }[]).map((v) => v.status)).toEqual(["proposed", "confirmed", "superseded"]);
    expect((read.decisions as { kind: string; origin: string }[]).map((d) => [d.kind, d.origin])).toEqual([
      ["confirm", "auto"],
      ["retract", "grant"],
    ]);
  });

  it("refuses a reason holding credentials with 422 secret-detected and stores nothing (API and MCP)", async () => {
    const { f, token, db } = await adopted();
    const response = await postRetract(f, token, "acme-0001", { version: 2, reason: "Adminpasswort: " + "Gx7!k2pQ" });
    expect(response.status).toBe(422);
    const answer = await body(response);
    expect(answer).toEqual({ error: "secret-detected", message: "The reason contains credentials; nothing was stored." });
    expect(JSON.stringify(answer)).not.toContain("Gx7");

    f.person("anna@example.org", ["acme"], ["read", "propose"]);
    const mcp = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.mcp }) });
    clients.push(mcp);
    const result = await callTool(mcp, "rule_retract", { ref: "rule/acme-0001@2", reason: "The token is " + "ghp_" + "a".repeat(36) });
    expect(result.isError).toBe(true);
    expect(structured(result)).toEqual({ error: "secret-detected" });

    expect(db.prepare("SELECT max(version) AS v FROM rule_version WHERE rule_id = 'acme-0001'").get()).toEqual({ v: 2 });
    expect(db.prepare("SELECT count(*) AS n FROM decision WHERE kind = 'retract'").get()).toEqual({ n: 0 });
    expect(JSON.stringify(db.prepare("SELECT * FROM search_log").all())).not.toMatch(/Gx7|ghp_/);
  });

  it("answers not-auto-adopted with the remedy via MCP", async () => {
    const { f, db } = await adopted();
    personDecision(db, { decision: "review", version: 2 });
    f.person("anna@example.org", ["acme"], ["read", "propose"]);
    const mcp = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.mcp }) });
    clients.push(mcp);
    const result = await callTool(mcp, "rule_retract", { ref: "rule/acme-0001@2", reason: "wrong" });
    expect(result.isError).toBe(true);
    expect(structured(result)).toEqual({ error: "not-auto-adopted", current: "rule/acme-0001@2", remedy: REMEDY });
  });

  it("retracts via CLI rule retract as a thin client of the route (text, --json, exit codes)", async () => {
    const { f, token, db } = await adopted();
    const run = async (argv: string[]): Promise<{ code: number; out: string; err: string }> => {
      let out = "";
      let err = "";
      const code = await runCli(argv, {
        env: { GROUNDNOTE_URL: PUBLIC_URL, GROUNDNOTE_API_TOKEN: token },
        stdout: (t) => (out += t),
        stderr: (t) => (err += t),
        serve: () => Promise.resolve(),
        fetch: (url, init) => Promise.resolve(f.app.request(url, init)),
        home: "/nonexistent",
      });
      return { code, out, err };
    };

    expect((await run(["rule", "retract", "rule/acme-0001", "--reason", "wrong"])).code).toBe(2);
    expect((await run(["rule", "retract", "rule/acme-0001@2"])).code).toBe(2);
    const outdated = await run(["rule", "retract", "rule/acme-0001@1", "--reason", "wrong"]);
    expect(outdated).toMatchObject({ code: 1, out: "" });
    expect(outdated.err).toMatch(/^version-outdated: HTTP 409/);

    const text = await run(["rule", "retract", "rule/acme-0001@2", "--reason", "The person says this was a joke."]);
    expect(text.code).toBe(0);
    expect(text.out).toBe("");
    expect(text.err).toContain("ref: rule/acme-0001@3");
    expect(text.err).toContain("status: superseded");
    expect(text.err).toContain("valid_until: 2026-11-05");
    expect(db.prepare("SELECT kind, decided_by FROM decision WHERE kind = 'retract'").all()).toHaveLength(1);

    const again = await run(["rule", "retract", "rule/acme-0001@3", "--reason", "wrong", "--json"]);
    expect(again.code).toBe(1);
    expect(again.err).toMatch(/^already-decided/);
  });

  it("prints the JSON answer with --json", async () => {
    const { f, token } = await adopted();
    let out = "";
    const code = await runCli(["rule", "retract", "rule/acme-0001@2", "--reason", "wrong", "--json"], {
      env: { GROUNDNOTE_URL: PUBLIC_URL, GROUNDNOTE_API_TOKEN: token },
      stdout: (t) => (out += t),
      stderr: () => undefined,
      serve: () => Promise.resolve(),
      fetch: (url, init) => Promise.resolve(f.app.request(url, init)),
      home: "/nonexistent",
    });
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual({ ref: "rule/acme-0001@3", status: "superseded", valid_until: "2026-11-05" });
  });
});
