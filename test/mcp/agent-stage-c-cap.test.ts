import { performance } from "node:perf_hooks";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import type { RerankerConfig } from "../../src/config/file.js";
import { jsonLogger } from "../../src/log.js";
import { recordUsage } from "../../src/search/rerank/budget.js";
import { jevClient } from "../../src/search/rerank/jev-client.js";
import { RerankStage } from "../../src/search/rerank/stage-c.js";
import { FullSearchAnswer } from "../../src/search/schemas.js";
import type { SearchStages } from "../../src/search/search.js";
import { mcpClient } from "../e2e/stack.js";
import { accessApp, AUD, type AppFixture } from "../http/fixture.js";
import { API_KEY, answerWith, FakeJev } from "../search/rerank/fake-jev.js";
import { addRule } from "../search/support.js";
import { insert, jamieSource, NOW } from "../support/db.js";

const CAP: RerankerConfig = { enabled: true, provider: "typesafe", model: "jev-1.14.0", monthly_cap_usd: 5, monthly_cap_usd_per_grant: 1, monthly_cap_usd_agents: 0.042, timeout_ms: 600_000, threshold: 0.5, threshold_proactive: 0.5 };
const REASON = "monthly cap of 0.042 USD for agent grants reached (2026-11, Europe/Berlin)";

const fixtures: AppFixture[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const f of fixtures.splice(0)) f.close();
});

/** An app whose stage c is the real one over the app's own ops store, with an invented rule on hooks. */
async function world(jev: FakeJev): Promise<AppFixture> {
  const stages: SearchStages = { b: null, c: null };
  const f = await accessApp(["acme"], { stages });
  fixtures.push(f);
  const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
  stages.c = new RerankStage({ reranker: CAP, scopes: [{ name: "acme", reranker: true, providers_allowed: ["typesafe"] }], client, ops: f.stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger(() => undefined) });
  const acme = f.stores.scopes.open("acme");
  insert(acme, "source", jamieSource());
  addRule(acme, { status: "confirmed", statement: "Black hooks are out of stock until May.", keywords: ["haken"] });
  return f;
}

async function connect(f: AppFixture, claims: Record<string, unknown>): Promise<Client> {
  const client = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign(claims, { aud: AUD.mcp }) });
  clients.push(client);
  return client;
}

async function stageC(client: Client): Promise<{ state: string; reason?: string | null | undefined }> {
  const result = CallToolResultSchema.parse(await client.callTool({ name: "search_rules", arguments: { scopes: ["acme"], text: "haken", detail: "full" } }));
  expect(result.isError).not.toBe(true);
  return FullSearchAnswer.parse(result.structuredContent).stages.c;
}

async function readinessC(client: Client): Promise<unknown> {
  const result = CallToolResultSchema.parse(await client.callTool({ name: "scopes", arguments: {} }));
  expect(result.isError).not.toBe(true);
  return (result.structuredContent as { scopes: { stages: { c: unknown } }[] }).scopes.map((s) => s.stages.c);
}

describe("the agents' stage c cap through MCP (D435)", () => {
  it("an agent grant's search_rules answers budget with the reason once agents reached the cap; a person's still reranks", async () => {
    const jev = new FakeJev([answerWith(() => 0.9)]);
    const f = await world(jev);
    const agent = f.stores.ops.createGrant({ kind: "agent", auth: "access-agent", identity: "ci-reader", scopes: ["acme"], rights: ["read"], label: null, expiresInDays: 30 });
    f.person("anna@example.org", ["acme"], ["read"]);
    const other = f.stores.ops.createGrant({ kind: "agent", auth: "access-agent", identity: "nightly-digest", scopes: ["acme"], rights: ["read"], label: null, expiresInDays: 30 });
    recordUsage(f.stores.ops, { now: NOW, zone: "Europe/Berlin", provider: "typesafe", model: "jev-1.14.0", scope: "acme", grantId: other.id, calls: 1, unmeteredCalls: 0, inputTokens: 1_000_000, outputTokens: 0 });

    const asAgent = await connect(f, { common_name: "ci-reader" });
    expect(await stageC(asAgent)).toMatchObject({ state: "budget", reason: REASON });
    expect(await readinessC(asAgent)).toEqual(["budget"]);
    expect(jev.calls).toHaveLength(0);
    expect(agent.id.startsWith("agent:")).toBe(true);

    const asPerson = await connect(f, { email: "anna@example.org" });
    expect((await stageC(asPerson)).state).toBe("ran");
    expect(await readinessC(asPerson)).toEqual(["on"]);
    expect(jev.calls).toHaveLength(1);
  });
});
