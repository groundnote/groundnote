import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { answerChars } from "../../src/mcp/tools/search-rules.js";
import { SEARCH_COMPACT_MAX_CHARS } from "../../src/search/compact.js";
import { CompactSearchResponse, FullSearchAnswer, SearchResponse } from "../../src/search/schemas.js";
import { accessApp, AUD, PUBLIC_URL, type AppFixture } from "../http/fixture.js";
import { proposalBody, serviceBearer, storeSources } from "../http/proposal-fixtures.js";
import { addRule } from "../search/support.js";
import { insert, jamieSource } from "../support/db.js";
import { compactRuleHead, ruleHead } from "../support/heads.js";

const fixtures: AppFixture[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const f of fixtures.splice(0)) f.close();
});

async function client(): Promise<{ f: AppFixture; mcp: Client }> {
  const f = await accessApp();
  fixtures.push(f);
  f.person("anna@example.org", ["acme"], ["read", "propose"]);
  const jwt = await f.sign({ email: "anna@example.org" }, { aud: AUD.mcp });
  const transport = new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/mcp`), {
    fetch: async (url, init) => f.app.request(url, init),
    requestInit: { headers: { "cf-access-jwt-assertion": jwt } },
  });
  const mcp = new Client({ name: "groundnote-test", version: "0.0.0" });
  await mcp.connect(transport);
  clients.push(mcp);
  return { f, mcp };
}

async function call(mcp: Client, name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  const result = CallToolResultSchema.parse(await mcp.callTool({ name, arguments: args }));
  expect(result.isError).not.toBe(true);
  return result;
}

/** What a client receives: the larger of the model text and the structured JSON. */
function chars(result: CallToolResult): number {
  const [content] = result.content;
  const text = content?.type === "text" ? content.text.length : 0;
  return Math.max(text, JSON.stringify(result.structuredContent).length);
}

/** The uncapped full form, as HTTP keeps it, and its size as JSON. */
async function httpFull(f: AppFixture, body: Record<string, unknown>): Promise<{ full: SearchResponse; size: number }> {
  const { token } = serviceBearer(f, ["acme"], ["read"]);
  const text = await (await f.app.request("/v1/search", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) })).text();
  return { full: SearchResponse.parse(JSON.parse(text)), size: text.length };
}

const SHARED = [{ kind: "product", name: "Haken RAL 9005", ref: null }];

/** `count` confirmed rules on one source that all share a relation, each with a quote of `quoteChars`. */
function seedRules(f: AppFixture, count: number, quoteChars: number): void {
  const db = f.stores.scopes.open("acme");
  insert(db, "source", jamieSource({ title: "Weekly purchasing meeting", link: "https://jamie.example/m1" }));
  for (let i = 1; i <= count; i += 1) {
    const quote = `Bei den schwarzen Haken Nummer ${String(i)} fragen wir vor jeder Bestellung die Lieferzeit ab. `.repeat(20).slice(0, quoteChars);
    addRule(db, {
      status: "confirmed",
      statement: `Ask for the delivery time before ordering black hooks of series ${String(i)}.`,
      keywords: ["haken", "lieferzeit"],
      relations: SHARED,
      quote,
      sourceId: "jamie:m1",
      timestampS: 60 * i,
      saidAt: `2026-03-${String(10 + (i % 18)).padStart(2, "0")}T09:00:00Z`,
    });
  }
}

const QUERY = { scopes: ["acme"], text: "schwarze Haken Lieferzeit" };

describe("search output of the configured instance (docs/memory.md §9)", () => {
  it("names the channels the config does not read, over MCP and over HTTP", async () => {
    const { f, mcp } = await client();
    seedRules(f, 1, 100);
    const answer = SearchResponse.parse((await call(mcp, "search_rules", { ...QUERY, detail: "full" })).structuredContent);
    expect(answer.not_connected).toEqual(expect.arrayContaining(["gmail", "proton"]));
    const { token } = serviceBearer(f, ["acme"], ["read"]);
    const response = await f.app.request("/v1/search", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(QUERY) });
    expect(SearchResponse.parse(await response.json()).not_connected).toEqual(answer.not_connected);
  });
});

describe("search_rules full answer (practice test Q4)", () => {
  it("keeps detail full within the same size cap and says how many bundles it left out", async () => {
    const { f, mcp } = await client();
    seedRules(f, 10, 300);
    const result = await call(mcp, "search_rules", { ...QUERY, detail: "full" });
    const answer = FullSearchAnswer.parse(result.structuredContent);
    expect(chars(result)).toBeLessThanOrEqual(SEARCH_COMPACT_MAX_CHARS);
    expect(answer.bundles.length).toBeGreaterThan(0);
    expect(answer.truncated?.omitted).toBe(10 - answer.bundles.length);
    expect(answer.bundles.map((b) => b.head.ref)).toEqual((await httpFull(f, QUERY)).full.bundles.slice(0, answer.bundles.length).map((b) => b.head.ref));
    const small = FullSearchAnswer.parse((await call(mcp, "search_rules", { ...QUERY, limit: 1, detail: "full" })).structuredContent);
    expect(small).toMatchObject({ truncated: null });
  });
});

describe("search_rules compact answer", () => {
  it("lists each group entry once and keeps the head fields of the full answer", async () => {
    const { f, mcp } = await client();
    // 300-character quotes sat 200 characters under the cap before `trust` (§17.10 V1) added about 110 per bundle.
    seedRules(f, 10, 250);

    const { full, size } = await httpFull(f, QUERY);
    const compactResult = await call(mcp, "search_rules", QUERY);
    const compact = CompactSearchResponse.parse(compactResult.structuredContent);
    console.info(`search_rules, 10 bundles with a shared relation: full ${String(size)} chars, compact ${String(chars(compactResult))} chars`);

    expect(full.bundles).toHaveLength(10);
    expect(compact.bundles.map((b) => b.head.ref)).toEqual(full.bundles.map((b) => b.head.ref));
    expect(compact.truncated).toBeNull();
    const states = (stages: typeof full.stages): unknown => Object.values(stages).map(({ state, reason }) => [state, reason]);
    expect(states(compact.stages)).toEqual(states(full.stages));
    expect(chars(compactResult)).toBeLessThan(SEARCH_COMPACT_MAX_CHARS);
    expect(chars(compactResult) * 4).toBeLessThan(answerChars({ ...full, truncated: null }));

    const [first] = full.bundles;
    const [head] = compact.bundles;
    if (first === undefined || head === undefined) throw new Error("no bundle");
    const full0 = ruleHead(first);
    expect(head.head).toMatchObject({
      ref: full0.ref,
      title: full0.title,
      quote: full0.source.quote,
      date: full0.date,
      valid_from: full0.valid_from,
      recheck: full0.recheck,
      source: { kind: "jamie", id: "jamie:m1", timestamp: full0.source.timestamp, link: full0.source.link },
    });
    expect(head.line).toBe(first.line);
    expect(head.groups).toEqual(
      first.groups.filter((g) => g.kind !== "source").map((g) => ({ kind: g.kind, count: g.count, refs: g.entries.map((e) => e.ref) })),
    );

    const named = new Set(compact.bundles.flatMap((b) => b.groups.flatMap((g) => g.refs)));
    expect(compact.related.map((r) => r.ref).sort()).toEqual([...named].sort());
    expect(new Set(compact.related.map((r) => r.ref)).size).toBe(compact.related.length);
  });

  it("drops whole bundles from the end to stay within the cap and says how many", async () => {
    const { f, mcp } = await client();
    seedRules(f, 50, 2000);

    const { full, size } = await httpFull(f, { ...QUERY, limit: 50 });
    const compactResult = await call(mcp, "search_rules", { ...QUERY, limit: 50 });
    const compact = CompactSearchResponse.parse(compactResult.structuredContent);
    console.info(`search_rules, 50 bundles with 2000-char quotes: full ${String(size)} chars, compact ${String(chars(compactResult))} chars`);

    expect(full.bundles).toHaveLength(50);
    expect(chars(compactResult)).toBeLessThanOrEqual(SEARCH_COMPACT_MAX_CHARS);
    expect(compact.bundles.length).toBeGreaterThan(0);
    expect(compact.truncated?.omitted).toBe(50 - compact.bundles.length);
    expect(compact.bundles.map((b) => b.head.ref)).toEqual(full.bundles.slice(0, compact.bundles.length).map((b) => b.head.ref));
    const [content] = compactResult.content;
    expect(content?.type === "text" ? content.text : "").toContain(`truncated.omitted: ${String(50 - compact.bundles.length)}`);
  });
});

describe("search_rules with include_proposals (P17)", () => {
  it("shows a proposal right after propose_rule by default and with include_proposals, never with false", async () => {
    const { f, mcp } = await client();
    storeSources(f);
    await call(mcp, "propose_rule", proposalBody());
    expect((await call(mcp, "open_proposals", { scope: "acme" })).structuredContent).toMatchObject({
      proposals: [{ ref: "rule/acme-0001@1" }],
    });

    const words = { scopes: ["acme"], text: "delivery time before ordering black hooks" };
    const withProposals = CompactSearchResponse.parse((await call(mcp, "search_rules", { ...words, include_proposals: true })).structuredContent);
    expect(withProposals.bundles.map((b) => [b.head.ref, compactRuleHead(b).status])).toEqual([["rule/acme-0001@1", "proposed"]]);
    const byDefault = CompactSearchResponse.parse((await call(mcp, "search_rules", words)).structuredContent);
    expect(byDefault.bundles.map((b) => [b.head.ref, compactRuleHead(b).trust])).toEqual([["rule/acme-0001@1", { level: "unconfirmed", basis: null, conflicts: [] }]]);
    const without = CompactSearchResponse.parse((await call(mcp, "search_rules", { ...words, include_proposals: false })).structuredContent);
    expect(without.bundles).toEqual([]);
    expect(without.abstained?.reason).toBe("no-candidate");
  });
});
