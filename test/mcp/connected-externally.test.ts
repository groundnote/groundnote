import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, describe, expect, it } from "vitest";
import { callTool, mcpClient, structured } from "../e2e/stack.js";
import { accessApp, AUD, type AppFixture } from "../http/fixture.js";

const fixtures: AppFixture[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const f of fixtures.splice(0)) f.close();
});

/** `acme` declares Outlook as read from outside, `beta` has no key; no feeder reads either. */
async function setup(): Promise<Client> {
  const config = { scopes: [{ name: "acme", providers_allowed: [], connected_externally: ["outlook"] }, { name: "beta", providers_allowed: [] }] };
  const f = await accessApp(["acme", "beta"], { config });
  fixtures.push(f);
  f.person("anna@example.org", ["acme", "beta"], ["read", "propose"]);
  const mcp = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.mcp }) });
  clients.push(mcp);
  return mcp;
}

async function notConnectedOf(mcp: Client, name: string, args: Record<string, unknown>): Promise<unknown> {
  const result = await callTool(mcp, name, args);
  expect(result.isError, `${name}: ${JSON.stringify(result.structuredContent)}`).not.toBe(true);
  return structured(result).not_connected;
}

async function entityIn(mcp: Client, scope: string): Promise<string> {
  const created = structured(await callTool(mcp, "entity_create", { scope, type: "organisation", name: "Muster GmbH", parent_id: null }));
  return (created.entity as { id: string }).id;
}

describe("connected_externally over MCP (channel interface C3)", () => {
  it("leaves a declared channel out of not_connected in search_rules, entity_knowledge, timeline and open_items of its scope", async () => {
    const mcp = await setup();
    const query = { text: "Lieferzeit schwarze Haken", detail: "full" };
    const rest = ["jamie", "teams", "gmail", "proton", "notion", "clickup"];
    expect(await notConnectedOf(mcp, "search_rules", { ...query, scopes: ["acme"] })).toEqual(rest);
    const entity = await entityIn(mcp, "acme");
    expect(await notConnectedOf(mcp, "entity_knowledge", { id: entity })).toEqual(rest);
    expect(await notConnectedOf(mcp, "timeline", { entity })).toEqual(rest);
    expect(await notConnectedOf(mcp, "open_items", { scope: "acme" })).toEqual(rest);
  });

  it("changes nothing in a scope without the key, also in a search over both scopes", async () => {
    const mcp = await setup();
    const query = { text: "Lieferzeit schwarze Haken", detail: "full" };
    const all = ["jamie", "outlook", "teams", "gmail", "proton", "notion", "clickup"];
    expect(await notConnectedOf(mcp, "search_rules", { ...query, scopes: ["beta"] })).toEqual(all);
    expect(await notConnectedOf(mcp, "search_rules", { ...query, scopes: ["acme", "beta"], cross_scope: true })).toEqual(all);
    const entity = await entityIn(mcp, "beta");
    expect(await notConnectedOf(mcp, "entity_knowledge", { id: entity })).toEqual(all);
    expect(await notConnectedOf(mcp, "timeline", { entity })).toEqual(all);
    expect(await notConnectedOf(mcp, "open_items", { scope: "beta" })).toEqual(all);
  });
});
