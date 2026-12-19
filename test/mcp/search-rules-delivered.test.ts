import { performance } from "node:perf_hooks";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import type { RerankerConfig } from "../../src/config/file.js";
import { jsonLogger } from "../../src/log.js";
import { jevClient } from "../../src/search/rerank/jev-client.js";
import { RerankStage, type RerankScope } from "../../src/search/rerank/stage-c.js";
import { CompactSearchResponse, FullSearchAnswer, SearchResponse } from "../../src/search/schemas.js";
import type { SearchStages } from "../../src/search/search.js";
import { mcpClient } from "../e2e/stack.js";
import { accessApp, AUD, type AppFixture } from "../http/fixture.js";
import { serviceBearer } from "../http/proposal-fixtures.js";
import { API_KEY, answerWith, FakeJev, type Reply } from "../search/rerank/fake-jev.js";
import { addRule } from "../search/support.js";
import { insert, jamieSource } from "../support/db.js";

// Operator decision option A (stages-b-c.md §17.10, §17.11 question 2), proven through the real `search_rules` tool and its
// size cap (`SEARCH_COMPACT_MAX_CHARS`), not through the `delivered` port of search(). Invented data only.
const LIMITS: RerankerConfig = { enabled: true, provider: "typesafe", model: "jev-1.14.0", monthly_cap_usd: 5, monthly_cap_usd_per_grant: 1, monthly_cap_usd_agents: 1, timeout_ms: 600_000, threshold: 0.3, threshold_proactive: 0.5 };
// only TOP (0.9) reaches the threshold of a conversation; fillers (0.5) are kept by stage c but do not
const CONFIG = { memory: { output: { relevance_conversation: 0.7, relevance_proactive: 0.8 } } };
const TOP = "Black hooks are out of stock until May, the supplier said on the phone last week.";
const filler = (i: number): string => `Hooks hooks hooks for the hall, row ${String(i)}.`;
const SMALL = { P1: "Hooks hooks hooks for the hall.", C2: "Hooks for the hall are ordered in spring.", C3: TOP } as const;
const SCORE = (rule: string): number => (rule === TOP ? 0.9 : rule.startsWith("Hooks hooks hooks for the hall, row") ? 0.5 : rule === SMALL.C2 ? 0.6 : 0);
const QUOTE = (chars: number): string => "Wir fragen vor jeder Bestellung der schwarzen Haken die Lieferzeit ab. ".repeat(Math.ceil(chars / 70)).slice(0, chars);

const fixtures: AppFixture[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const f of fixtures.splice(0)) f.close();
});

const isVerdict = (body: string): boolean => (JSON.parse(body) as { state: { rules?: string } }).state.rules !== undefined;

interface World {
  f: AppFixture;
  jev: FakeJev;
  mcp: Client;
  http: (body: Record<string, unknown>) => Promise<SearchResponse>;
}

/** The app with the real stage c over its own ops store; the client also gives the verdict `verdict` and records it. */
async function world(order: "reranker" | "pool", verdict: number, seed: (f: AppFixture) => void): Promise<World> {
  const stages: SearchStages = { b: null, c: null };
  const f = await accessApp(["acme"], { stages, config: CONFIG });
  fixtures.push(f);
  const score = answerWith(SCORE);
  const reply = (body: string): Reply => (isVerdict(body) ? { kind: "json", body: { answers: { "0": { noul: verdict } }, usage: { input_tokens: 10, output_tokens: 1 } } } : score(body));
  const jev = new FakeJev(Array.from({ length: 40 }, () => reply));
  const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
  const scopes: RerankScope[] = [{ name: "acme", reranker: true, providers_allowed: ["typesafe"], search_order: order }];
  stages.c = new RerankStage({ reranker: LIMITS, scopes, client, asker: client, ops: f.stores.ops, zone: "Europe/Berlin", now: () => new Date("2026-04-01T10:00:00Z"), log: jsonLogger(() => undefined) });
  insert(f.stores.scopes.open("acme"), "source", jamieSource());
  seed(f);
  f.person("anna@example.org", ["acme"], ["read"]);
  const mcp = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.mcp }) });
  clients.push(mcp);
  const { token } = serviceBearer(f, ["acme"], ["read"]);
  const http = async (body: Record<string, unknown>): Promise<SearchResponse> => {
    const response = await f.app.request("/v1/search", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(response.status).toBe(200);
    return SearchResponse.parse(await response.json());
  };
  return { f, jev, mcp, http };
}

async function tool(mcp: Client, args: Record<string, unknown>): Promise<unknown> {
  const result = CallToolResultSchema.parse(await mcp.callTool({ name: "search_rules", arguments: args }));
  expect(result.isError).not.toBe(true);
  return result.structuredContent;
}

/** Twenty fillers at 0.5 and TOP at 0.9, all with the same long quote; TOP is oldest and names the term once, so a+b puts it last. */
function crowd(quoteChars: number) {
  return (f: AppFixture): void => {
    const db = f.stores.scopes.open("acme");
    for (let i = 1; i <= 20; i += 1) addRule(db, { status: "confirmed", statement: filler(i), keywords: ["haken"], quote: QUOTE(quoteChars), saidAt: `2026-03-${String(30 - i).padStart(2, "0")}T09:00:00Z` });
    addRule(db, { status: "confirmed", statement: TOP, keywords: ["haken"], quote: QUOTE(quoteChars), saidAt: "2026-02-01T09:00:00Z" });
  };
}

const statements = (bundles: readonly { head: object }[]): string[] => bundles.map((b) => ("title" in b.head && typeof b.head.title === "string" ? b.head.title : "?"));
const verdictCalls = (jev: FakeJev): string[][] =>
  jev.calls.filter((call) => isVerdict(call.body)).map((call) => ((JSON.parse(call.body) as { state: { rules: string } }).state.rules.split("\n")));

const QUERY = { scopes: ["acme"], text: "hooks", include_proposals: true, limit: 50 };

describe("search_rules assesses coverage on what the tool delivers (option A, §17.10)", () => {
  it("pool order: the cap drops the only head at the threshold, so the delivered answer is partial", async () => {
    const w = await world("pool", 0.9, crowd(4000));
    const uncapped = await w.http(QUERY);
    expect(uncapped.coverage).toBe("covered");
    const answer = CompactSearchResponse.parse(await tool(w.mcp, QUERY));
    expect(answer.truncated?.omitted).toBeGreaterThan(0);
    // TOP stands in the uncapped pool answer, behind what the cap keeps
    expect(statements(uncapped.bundles).indexOf(TOP)).toBeGreaterThanOrEqual(answer.bundles.length);
    expect(statements(answer.bundles)).toEqual(statements(uncapped.bundles).slice(0, answer.bundles.length));
    expect(answer.coverage).toBe("partial");
  });

  it("c's order: a low verdict over heads the cap drops still holds for the delivered part, as over HTTP", async () => {
    const w = await world("reranker", 0.1, crowd(4000));
    const uncapped = await w.http(QUERY);
    // over HTTP every judged head is delivered, so the low verdict lowers the answer
    expect(uncapped.coverage).toBe("none");
    const answer = FullSearchAnswer.parse(await tool(w.mcp, { ...QUERY, detail: "full" }));
    const kept = statements(answer.bundles);
    expect(kept[0]).toBe(TOP);
    const judged = verdictCalls(w.jev).at(-1) ?? [];
    expect(judged.length).toBeGreaterThan(kept.length);
    // the verdict judged more heads than the agent gets: fewer heads never answer more, so its 0.1 still says none;
    // voiding it must not raise the claim (S4, R7)
    expect(answer.coverage).toBe("none");
  });

  it("detail full: the cap already cuts the first bundle, the answer delivers no head and claims partial (§17.11)", async () => {
    const w = await world("reranker", 0.9, (f) => {
      addRule(f.stores.scopes.open("acme"), { status: "confirmed", statement: TOP, keywords: ["haken"], quote: QUOTE(40_000) });
    });
    expect((await w.http(QUERY)).coverage).toBe("covered");
    const full = FullSearchAnswer.parse(await tool(w.mcp, { ...QUERY, detail: "full" }));
    expect(full.bundles).toEqual([]);
    expect(full.truncated).toEqual({ omitted: 1 });
    expect(full.coverage).toBe("partial");
    // the compact form cuts the quote instead and keeps the head, so it is covered
    const compact = CompactSearchResponse.parse(await tool(w.mcp, QUERY));
    expect(statements(compact.bundles)).toEqual([TOP]);
    expect(compact.coverage).toBe("covered");
  });

  it.each([
    ["reranker", 1],
    ["reranker", 3],
    ["pool", 1],
    ["pool", 2],
    ["pool", 3],
  ] as const)("without a cut the tool says what search() says: %s, limit %i", async (order, limit) => {
    const w = await world(order, 0.9, (f) => {
      const db = f.stores.scopes.open("acme");
      addRule(db, { status: "proposed", statement: SMALL.P1, keywords: ["haken"], saidAt: "2026-03-19T09:00:00Z" });
      addRule(db, { status: "confirmed", statement: SMALL.C2, keywords: ["haken"], saidAt: "2026-03-18T09:00:00Z" });
      addRule(db, { status: "confirmed", statement: SMALL.C3, keywords: ["haken"], saidAt: "2026-03-17T09:00:00Z" });
    });
    const body = { ...QUERY, limit };
    const uncapped = await w.http(body);
    for (const detail of ["compact", "full"] as const) {
      const answer = await tool(w.mcp, { ...body, detail });
      const parsed = detail === "full" ? FullSearchAnswer.parse(answer) : CompactSearchResponse.parse(answer);
      expect(parsed.truncated).toBeNull();
      expect(statements(parsed.bundles)).toEqual(statements(uncapped.bundles));
      expect(parsed.coverage).toBe(uncapped.coverage);
      expect(parsed.coverage).toBe(statements(parsed.bundles).includes(TOP) ? "covered" : "partial");
    }
  });

  it("an unconfirmed proposal on rank 1 of a pool answer says so, full and compact", async () => {
    const w = await world("pool", 0.9, (f) => {
      const db = f.stores.scopes.open("acme");
      addRule(db, { status: "proposed", statement: SMALL.P1, keywords: ["haken"], saidAt: "2026-03-19T09:00:00Z" });
      addRule(db, { status: "confirmed", statement: SMALL.C3, keywords: ["haken"], saidAt: "2026-03-17T09:00:00Z" });
    });
    for (const detail of ["compact", "full"] as const) {
      const answer = await tool(w.mcp, { ...QUERY, limit: 1, detail });
      const [first] = (detail === "full" ? FullSearchAnswer.parse(answer) : CompactSearchResponse.parse(answer)).bundles;
      expect(first?.head).toMatchObject({ title: SMALL.P1, status: "proposed" });
      expect(first?.line.startsWith("Unconfirmed")).toBe(true);
    }
  });
});
