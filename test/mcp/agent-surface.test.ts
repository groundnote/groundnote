import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_OPERATIONS } from "../../src/auth/scope-check.js";
import type { Grant, GrantKind } from "../../src/db/ops-store.js";
import { PROMPT_TOOLS } from "../../src/mcp/prompts.js";
import { TOOL_OPERATION } from "../../src/mcp/server.js";
import { knowledgeCacheOf } from "../../src/mcp/tools/entity-knowledge.js";
import { mcpClient } from "../e2e/stack.js";
import { seedEntity } from "../graph/support.js";
import { accessApp, AUD, type AppFixture, type FixtureOptions } from "../http/fixture.js";

/** The read tools of §5.4 an agent grant is served. */
const AGENT_TOOLS = [
  "entity_knowledge",
  "entity_path",
  "entity_resolve",
  "entity_tree",
  "link_list",
  "open_items",
  "open_proposals",
  "provenance",
  "read_rule",
  "rule_ask_operator",
  "scopes",
  "search_rules",
  "timeline",
];

/** A page hash no read computes. */
const STALE = "0".repeat(64);

/** Prompt arguments that pass every prompt's schema. */
const PROMPT_ARGS: Record<keyof typeof PROMPT_TOOLS, Record<string, string>> = {
  prepare_reply: { scope: "acme", message: "Wann kommt die Lieferung?" },
  create_level: { scope: "acme", name: "Vertrieb Nord", type: "department" },
  file_incoming_mail: { scope: "acme", source: "mail:<m1@example.org>" },
  assign_document: { scope: "acme", ref: "source/mail:<m1@example.org>" },
  restructure: { scope: "acme", entity: "Vertrieb Nord", new_parent: "top" },
  import_from_connector: { scope: "acme", request: "Mails des Lieferanten" },
  where_does_this_belong: { scope: "acme", description: "Ein Angebot für Presse 7" },
};

const fixtures: AppFixture[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const f of fixtures.splice(0)) f.close();
});

async function app(options: FixtureOptions = {}): Promise<AppFixture> {
  const f = await accessApp(["acme"], options);
  fixtures.push(f);
  return f;
}

const agentGrant = (f: AppFixture): Grant =>
  f.stores.ops.createGrant({ kind: "agent", auth: "access-agent", identity: "ci-reader", scopes: ["acme"], rights: ["read"], label: null, expiresInDays: 30 });

const agentHeaders = async (f: AppFixture): Promise<Record<string, string>> => ({ "cf-access-jwt-assertion": await f.sign({ common_name: "ci-reader" }, { aud: AUD.mcp }) });
const personHeaders = async (f: AppFixture): Promise<Record<string, string>> => ({ "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.mcp }) });

async function connect(f: AppFixture, headers: Record<string, string>): Promise<Client> {
  const client = await mcpClient(f.app, headers);
  clients.push(client);
  return client;
}

/** A fixture with an agent grant and a person grant (read, propose) on `acme`, and a client for each. */
async function both(options: FixtureOptions = {}): Promise<{ f: AppFixture; agent: Client; person: Client; grant: Grant }> {
  const f = await app(options);
  const grant = agentGrant(f);
  f.person("anna@example.org", ["acme"], ["read", "propose"]);
  return { f, grant, agent: await connect(f, await agentHeaders(f)), person: await connect(f, await personHeaders(f)) };
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  return CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
}

async function promptText(client: Client, name: string, args: Record<string, string>): Promise<string> {
  const [first] = (await client.getPrompt({ name, arguments: args })).messages;
  return first?.content.type === "text" ? first.content.text : "";
}

/** The MCP tools a text names, as whole words. */
const toolsNamedIn = (text: string): string[] => Object.keys(TOOL_OPERATION).filter((tool) => new RegExp(`\\b${tool}\\b`).test(text)).sort();

describe("the MCP surface of an agent grant (§5.4, slice G4)", () => {
  it("lists exactly the tools whose operation is in AGENT_OPERATIONS; a person still lists all 26", async () => {
    const { agent, person } = await both();
    const listed = (await agent.listTools()).tools.map((t) => t.name).sort();
    expect(listed).toEqual(AGENT_TOOLS);
    expect(listed).toEqual(Object.entries(TOOL_OPERATION).filter(([, operation]) => AGENT_OPERATIONS.has(operation)).map(([tool]) => tool).sort());
    expect((await person.listTools()).tools.map((t) => t.name).sort()).toEqual(Object.keys(TOOL_OPERATION).sort());
    expect(Object.keys(TOOL_OPERATION)).toHaveLength(26);
  });

  it("answers propose_rule and every other unlisted tool as an unknown tool, before any scope check", async () => {
    const { f, agent, person } = await both();
    const unlisted = Object.keys(TOOL_OPERATION).filter((tool) => !AGENT_TOOLS.includes(tool));
    expect(unlisted).toContain("propose_rule");
    for (const tool of unlisted) {
      const result = await call(agent, tool, { scope: "acme" });
      expect(result.isError, tool).toBe(true);
      expect(result.structuredContent, tool).toBeUndefined();
      expect(result.content, tool).toEqual([{ type: "text", text: `MCP error -32602: Tool ${tool} not found` }]);
    }
    expect(f.stores.scopes.open("acme").prepare("SELECT count(*) FROM search_log").pluck().get()).toBe(0);
    expect((await call(person, "propose_rule", { scope: "acme" })).content).not.toEqual([{ type: "text", text: "MCP error -32602: Tool propose_rule not found" }]);
  });

  it("offers an agent only the prompts whose text names its tools; a person keeps all seven", async () => {
    const { agent, person } = await both();
    for (const [name, args] of Object.entries(PROMPT_ARGS)) {
      expect(toolsNamedIn(await promptText(person, name, args)), name).toEqual([...PROMPT_TOOLS[name as keyof typeof PROMPT_TOOLS]].sort());
    }
    expect((await person.listPrompts()).prompts.map((p) => p.name).sort()).toEqual(Object.keys(PROMPT_TOOLS).sort());
    const offered = (await agent.listPrompts()).prompts.map((p) => p.name);
    expect(offered).toEqual(["prepare_reply"]);
    for (const name of offered) {
      const named = toolsNamedIn(await promptText(agent, name, PROMPT_ARGS[name as keyof typeof PROMPT_TOOLS]));
      expect(named.filter((tool) => !AGENT_TOOLS.includes(tool)), name).toEqual([]);
    }
    await expect(agent.getPrompt({ name: "create_level", arguments: PROMPT_ARGS.create_level })).rejects.toThrow(/Prompt create_level not found/);
  });

  it("answers prompts/get of every prompt it does not offer an agent as unknown, while a person gets each", async () => {
    const { agent, person } = await both();
    const withheld = Object.keys(PROMPT_TOOLS).filter((name) => name !== "prepare_reply") as (keyof typeof PROMPT_TOOLS)[];
    expect(withheld).toHaveLength(6);
    for (const name of withheld) {
      await expect(agent.getPrompt({ name, arguments: PROMPT_ARGS[name] }), name).rejects.toThrow(`Prompt ${name} not found`);
      expect((await person.getPrompt({ name, arguments: PROMPT_ARGS[name] })).messages.length, name).toBeGreaterThan(0);
    }
  });

  it("reads entity_knowledge for an agent without touching the page cache, and the page is the person's", async () => {
    const { f, grant, agent, person } = await both();
    const db = f.stores.scopes.open("acme");
    const org = seedEntity(db, { name: "Beispiel GmbH", type: "organisation" });
    const rows = (): unknown => ({ pages: db.prepare("SELECT * FROM knowledge_page").all(), refs: db.prepare("SELECT * FROM knowledge_page_ref").all() });
    const read = await call(agent, "entity_knowledge", { id: org });
    expect(read.isError).not.toBe(true);
    expect(rows()).toEqual({ pages: [], refs: [] });
    db.prepare("INSERT INTO knowledge_page (entity, input_hash, built_at, body) VALUES (?, ?, ?, ?)").run(`entity/${org}`, STALE, "2026-01-01T00:00:00.000Z", JSON.stringify({ summary: null }));
    const before = rows();
    expect((await call(agent, "entity_knowledge", { id: org })).structuredContent).toEqual(read.structuredContent);
    expect(rows()).toEqual(before);
    expect((await call(person, "entity_knowledge", { id: org })).structuredContent).toEqual(read.structuredContent);
    expect(db.prepare("SELECT input_hash FROM knowledge_page").pluck().all()).not.toContain(STALE);
    expect(db.prepare("SELECT grant_id FROM search_log WHERE operation = 'read_knowledge'").pluck().all()).toEqual([grant.id, grant.id, expect.not.stringMatching(/^agent:/)]);
  });

  it("lets only a person write the page cache: an agent, a service and a kind it does not know read it (fail closed)", () => {
    expect(knowledgeCacheOf("person")).toBe("write");
    // "robot" stands for a kind added later or a value the type does not know
    const kinds: readonly string[] = ["agent", "service", "robot"];
    for (const kind of kinds as readonly GrantKind[]) expect(knowledgeCacheOf(kind), kind).toBe("read");
  });

  it("counts an agent's requests apart from a person's", async () => {
    const f = await app({ config: { limits: { grant_requests_per_minute: 1 } } });
    agentGrant(f);
    f.person("anna@example.org", ["acme"], ["read"]);
    const post = async (headers: Record<string, string>): Promise<number> =>
      (
        await f.app.request("/mcp", {
          method: "POST",
          headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }),
        })
      ).status;
    expect(await post(await agentHeaders(f))).toBe(200);
    expect(await post(await agentHeaders(f))).toBe(429);
    expect(await post(await personHeaders(f))).toBe(200);
  });
});
