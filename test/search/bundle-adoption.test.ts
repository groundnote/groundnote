import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { decide } from "../../src/decision/decide.js";
import { buildExport } from "../../src/export/export.js";
import { RULE_RETRACT_DESCRIPTION } from "../../src/mcp/tools/rule-retract.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { parseRendered } from "../../src/security/untrusted.js";
import { callTool, mcpClient, structured } from "../e2e/stack.js";
import { accessApp, AUD, body, type AppFixture } from "../http/fixture.js";
import { postProposal, proposalBody, serviceBearer, storeSources } from "../http/proposal-fixtures.js";
import { NOW } from "../support/db.js";
import { DECIDE_STRUCTURE } from "../memory/identity/support.js";

const fixtures: AppFixture[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const f of fixtures.splice(0)) f.close();
});

const STATEMENT = "Ask for the delivery time before ordering black hooks.";
const MARKING = "auto-adopted on 2026-11-05, source jamie:m-42";
const AUTO = { kind: "auto", at: NOW.toISOString(), source: "jamie:m-42", marking: MARKING };

interface Setup {
  f: AppFixture;
  token: string;
  db: Db;
  mcp: Client;
}

async function setup(mode = "autonomous"): Promise<Setup> {
  const f = await accessApp(["acme", "beta"], { config: { approval: { mode }, limits: { requests_per_minute: 1000 } } });
  fixtures.push(f);
  storeSources(f);
  const { token } = serviceBearer(f);
  f.person("anna@example.org", ["acme"], ["read", "propose"]);
  const mcp = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.mcp }) });
  clients.push(mcp);
  return { f, token, db: f.stores.scopes.open("acme"), mcp };
}

async function propose(s: Setup, overrides: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const response = await postProposal(s.f, s.token, proposalBody(overrides));
  expect(response.status).toBe(201);
  return body(response);
}

function personConfirm(db: Db, id: string, version: number): void {
  const result = decide(db, id, { decision: "confirm", version }, { grantId: "person:1", identity: "anna@example.org", now: NOW, lexical: DEFAULT_OPTIONS, structure: DECIDE_STRUCTURE });
  expect(result.ok).toBe(true);
}

interface BundleOut {
  head: Record<string, unknown> & { ref: string };
  groups: { kind: string; entries: (Record<string, unknown> & { ref: string })[] }[];
  line: string;
}

async function search(s: Setup, extra: Record<string, unknown> = {}): Promise<BundleOut[]> {
  const response = await s.f.app.request("/v1/search", {
    method: "POST",
    headers: { authorization: `Bearer ${s.token}`, "content-type": "application/json" },
    body: JSON.stringify({ scopes: ["acme"], text: "Lieferzeit schwarze Haken", ...extra }),
  });
  expect(response.status).toBe(200);
  return ((await body(response)) as { bundles: BundleOut[] }).bundles;
}

function rendered(result: CallToolResult): { text: string; boundary: string } {
  const text = (result.content[0] as { text: string }).text;
  const boundary = /In this response <id> is ([0-9a-f]+)\./.exec(text)?.[1];
  if (boundary === undefined) throw new Error("no boundary");
  return { text, boundary };
}

/** Every property name of a JSON schema at any depth (properties, items, anyOf, definitions …). */
function propertyNames(schema: unknown): string[] {
  if (Array.isArray(schema)) return schema.flatMap(propertyNames);
  if (typeof schema !== "object" || schema === null) return [];
  const record = schema as Record<string, unknown>;
  const own = typeof record.properties === "object" && record.properties !== null ? Object.keys(record.properties) : [];
  return [...own, ...Object.values(record).flatMap(propertyNames)];
}

describe("adoption marking in every answer (docs/approval-modes.md §9)", () => {
  it("marks the head of an auto-adopted rule and its line", async () => {
    const s = await setup();
    await propose(s);
    const [bundle] = await search(s);
    expect(bundle?.head).toMatchObject({ ref: "rule/acme-0001@2", status: "confirmed", adoption: AUTO });
    expect(bundle?.line).toMatch(/^Auto-adopted Rule from 2026-03-12: Ask for the delivery time before ordering black hooks\./);
    expect(bundle?.line).toMatch(/; auto-adopted 0 days ago, not reviewed by a person$/);
    expect(bundle?.groups.find((g) => g.kind === "source")?.entries[0]).toMatchObject({ adoption: null });
  });

  it("marks a person-confirmed head as person, a proposal as null, and rule entries by their own decision", async () => {
    const s = await setup();
    await propose(s);
    // A successor proposal is a contradiction, so it waits for a person (§5.4).
    expect(await propose(s, { statement: "Ask for the delivery time and the colour before ordering black hooks.", supersedes: "acme-0001" })).toMatchObject({ adoption: "review" });
    const proposed = (await search(s, { include_proposals: true })).find((b) => b.head.ref === "rule/acme-0002@1");
    expect(proposed?.head.adoption).toBeNull();

    personConfirm(s.db, "acme-0002", 1);
    const bundle = (await search(s)).find((b) => b.head.ref === "rule/acme-0002@2");
    expect(bundle?.head.adoption).toEqual({ kind: "person", at: NOW.toISOString(), source: "jamie:m-42", marking: null });
    expect(bundle?.line).toMatch(/^Rule from 2026-03-12: /);
    expect(bundle?.line).toMatch(/; last reviewed 0 days ago$/);
    const predecessor = bundle?.groups.find((g) => g.kind === "predecessor")?.entries[0];
    expect(predecessor).toMatchObject({ ref: "rule/acme-0001@3", adoption: AUTO });
  });

  it("adds origin and mode to every decision and the outward classification to a read", async () => {
    const s = await setup("classified");
    await propose(s);
    const response = await s.f.app.request("/v1/rules/acme-0001", { headers: { authorization: `Bearer ${s.token}` } });
    expect(response.status).toBe(200);
    const read = (await body(response)) as { bundle: BundleOut; decisions: unknown[]; classification: unknown };
    expect(read.bundle.head.adoption).toEqual(AUTO);
    expect(read.decisions).toEqual([
      expect.objectContaining({ kind: "confirm", origin: "auto", mode: "classified", decided_by: "policy@r14", version: 1, new_version: 2 }),
    ]);
    expect(read.classification).toEqual({ outcome: "auto", reasons: [], ruleset: "r14", mode: "classified", classified_at: NOW.toISOString() });
  });

  it("writes adoption into the export frontmatter and names policy@r14 (<mode>) and retract in the history", async () => {
    const s = await setup();
    await propose(s);
    const retracted = await s.f.app.request("/v1/rules/acme-0001/retract", {
      method: "POST",
      headers: { authorization: `Bearer ${s.token}`, "content-type": "application/json" },
      body: JSON.stringify({ version: 2, reason: "wrong" }),
    });
    expect(retracted.status).toBe(200);
    const file = buildExport(s.db, { zone: "Europe/Berlin", now: NOW }).files.find((f) => f.name === "acme-0001.md");
    const text = file?.content.toString("utf8") ?? "";
    expect(text).toContain(`adoption: {"kind":"auto","at":"${NOW.toISOString()}"}`);
    expect(text).toMatch(/- Decision confirm on version 1 → version 2 · 2026-11-05 13:00 CET · policy@r14 \(autonomous\)\n/);
    expect(text).toMatch(/- Decision retract on version 2 → version 3 · 2026-11-05 13:00 CET · service:\d+\n {2}Reason: wrong\n/);
  });

  it("MCP text: propose_rule, search_rules and read_rule say auto-adopted and never human-confirmed for it (D89)", async () => {
    const s = await setup();
    const proposedResult = await callTool(s.mcp, "propose_rule", proposalBody());
    expect(structured(proposedResult)).toMatchObject({ adoption: "auto", status: "confirmed", marking: MARKING });
    const answer = rendered(proposedResult);
    expect(answer.text).toContain("marking: auto-adopted on 2026-11-05, source\n");
    expect(answer.text).toContain(`⟪gn:${answer.boundary} untrusted source=rule/acme-0001@2⟫jamie:m-42⟪/gn:${answer.boundary}⟫`);
    expect(parseRendered(answer.text, answer.boundary).filter((b) => b.kind === "confirmed")).toEqual([]);

    for (const result of [
      await callTool(s.mcp, "search_rules", { scopes: ["acme"], text: "Lieferzeit schwarze Haken" }),
      await callTool(s.mcp, "read_rule", { ref: "rule/acme-0001" }),
    ]) {
      const { text, boundary } = rendered(result);
      const blocks = parseRendered(text, boundary);
      expect(blocks.filter((b) => b.kind === "confirmed")).toEqual([]);
      expect(text).not.toContain("human-confirmed");
      expect(text).toContain(`⟪gn:${boundary} untrusted auto-adopted source=rule/acme-0001@2⟫${STATEMENT}⟪/gn:${boundary}⟫`);
      expect(text).toContain("head.adoption.marking: auto-adopted on 2026-11-05, source\n");
      expect(text).toMatch(/line: Auto-adopted Rule from 2026-03-12: \n/);
    }
  });

  it("MCP text keeps a person-confirmed statement human-confirmed", async () => {
    const s = await setup("manual");
    await propose(s);
    personConfirm(s.db, "acme-0001", 1);
    const { text, boundary } = rendered(await callTool(s.mcp, "search_rules", { scopes: ["acme"], text: "Lieferzeit schwarze Haken" }));
    expect(text).toContain(`⟪gn:${boundary} confirmed ref=rule/acme-0001@2⟫${STATEMENT}⟪/gn:${boundary}⟫`);
    expect(text).not.toContain("auto-adopted");
  });

  it("lists rule_retract among exactly 22 tools with its verbatim description (AT4)", async () => {
    const s = await setup();
    const { tools } = await s.mcp.listTools();
    expect(tools).toHaveLength(22);
    expect(tools.find((t) => t.name === "rule_retract")?.description).toBe(RULE_RETRACT_DESCRIPTION);
    expect(tools.map((t) => t.name).filter((n) => /confirm|reject|revoke|review|decide|approve|archive|revert/.test(n))).toEqual([]);
    for (const tool of tools) {
      for (const key of ["mode", "approval", "classes"]) expect(propertyNames(tool.inputSchema), `${tool.name}.${key}`).not.toContain(key);
    }
  });
});
