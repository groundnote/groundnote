import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { MCP_ANSWER_MAX_CHARS } from "../../src/contracts/output.js";
import { listProposals } from "../../src/domain/proposals.js";
import { resultChars } from "../../src/mcp/tools/entity-knowledge.js";
import { accessApp, AUD, PUBLIC_URL, type AppFixture } from "../http/fixture.js";
import { addRule } from "../search/support.js";
import { insert, jamieSource } from "../support/db.js";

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

async function openProposals(mcp: Client): Promise<CallToolResult> {
  const result = CallToolResultSchema.parse(await mcp.callTool({ name: "open_proposals", arguments: { scope: "acme" } }));
  expect(result.isError).not.toBe(true);
  return result;
}

/** What a client receives: the larger of the model text and the structured JSON. */
function chars(result: CallToolResult): number {
  const [content] = result.content;
  const text = content?.type === "text" ? content.text.length : 0;
  return Math.max(text, JSON.stringify(result.structuredContent).length);
}

/** Open proposals with statements near their 500-character cap, as a backlog of extraction leaves them. */
function seedProposals(f: AppFixture, count: number): void {
  const db = f.stores.scopes.open("acme");
  insert(db, "source", jamieSource({ title: "Weekly purchasing meeting", link: "https://jamie.example/m1" }));
  for (let i = 1; i <= count; i += 1) {
    addRule(db, {
      status: "proposed",
      statement: `Proposal ${String(i)}: ask for the delivery time before ordering black hooks. `.repeat(8).slice(0, 480),
      sourceId: "jamie:m1",
      timestampS: 60 * i,
    });
  }
}

interface OpenAnswer {
  proposals: { ref: string }[];
  total: number;
  truncated: { omitted: number } | null;
}

describe("open_proposals within the answer budget (practice test P2)", () => {
  it("keeps a backlog of 300 proposals within the cap, the newest ones, and says how many it left out", async () => {
    const { f, mcp } = await client();
    seedProposals(f, 300);
    const all = listProposals(f.stores.scopes.open("acme"), PUBLIC_URL);
    expect(JSON.stringify(all).length).toBeGreaterThan(MCP_ANSWER_MAX_CHARS);

    const result = await openProposals(mcp);
    const answer = result.structuredContent as unknown as OpenAnswer;

    expect(chars(result)).toBeLessThanOrEqual(MCP_ANSWER_MAX_CHARS);
    expect(answer.total).toBe(300);
    expect(answer.proposals.length).toBeGreaterThan(0);
    expect(answer.truncated?.omitted).toBe(300 - answer.proposals.length);
    expect(answer.proposals.map((p) => p.ref)).toEqual(all.slice(300 - answer.proposals.length).map((p) => p.ref));
    const oneMore = { ...answer, proposals: all.slice(299 - answer.proposals.length), truncated: { omitted: 299 - answer.proposals.length } };
    expect(resultChars(oneMore)).toBeGreaterThan(MCP_ANSWER_MAX_CHARS);
  });

  it("lists a short queue whole, with its total and no truncation", async () => {
    const { f, mcp } = await client();
    seedProposals(f, 3);

    const answer = (await openProposals(mcp)).structuredContent as unknown as OpenAnswer;

    expect(answer.total).toBe(3);
    expect(answer.truncated).toBeNull();
    expect(answer.proposals).toHaveLength(3);
  });
});
