import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { storeAndRefresh } from "../../src/decision/policy/source-refresh.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { jsonLogger } from "../../src/log.js";
import { SearchResponse } from "../../src/search/schemas.js";
import type { PassageCheck, PassageCheckHead, SearchOutput } from "../../src/search/search.js";
import { mcpClient } from "../e2e/stack.js";
import { accessApp, AUD, type AppFixture } from "../http/fixture.js";
import { serviceBearer } from "../http/proposal-fixtures.js";
import { SETTINGS } from "../search/support.js";
import { NOW } from "../support/db.js";

/** Invented Notion page with one passage on hooks. */
const PAGE = "notion:b2000000-0000-4000-8000-000000000001";
const CHECKED_AT = "2026-03-13T00:00:00.000Z";
const QUERY = { scopes: ["acme"], text: "Haken Regal" };
const OFF = { state: "off", duration_ms: null, reason: "only for a person or a service" };

const fixtures: AppFixture[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const f of fixtures.splice(0)) f.close();
});

/** A check port that answers every head `checked` and records what it was asked. */
function recordingCheck(): PassageCheck & { asked: PassageCheckHead[][] } {
  const asked: PassageCheckHead[][] = [];
  return { limit: 3, timeoutMs: 1000, asked, check: (heads) => { asked.push([...heads]); return Promise.resolve(heads.map(() => ({ state: "checked", checked_at: CHECKED_AT }))); } };
}

async function world(): Promise<{ f: AppFixture; port: ReturnType<typeof recordingCheck> }> {
  const port = recordingCheck();
  const searchOutput: SearchOutput = { thresholds: { relevance_conversation: 0.3, relevance_proactive: 0.5 }, notConnected: () => [], live: () => Promise.resolve([]), check: port };
  const f = await accessApp(["acme"], { memory: { searchOutput } });
  fixtures.push(f);
  const request = SourceRequest.parse({
    scope: "acme",
    source: { kind: "notion", id: PAGE, title: "Lager", occurred_at: "2026-03-10T08:00:00.000Z", sender: null, link: "https://www.notion.so/lager" },
    segments: [{ start_s: 0, speaker: null, text: "Haken liegen im Regal oben." }],
    attachments: [],
  });
  const stored = storeAndRefresh(f.stores.scopes.open("acme"), request, { feeder: "connector:acme-notion", now: NOW, search: SETTINGS, approval: undefined, release: undefined, agentEmails: new Set<string>(), log: jsonLogger(() => undefined) });
  if (!stored.ok) throw new Error(stored.conflict);
  return { f, port };
}

const logged = (f: AppFixture): { grant_id: string; check: unknown }[] =>
  (f.stores.scopes.open("acme").prepare("SELECT grant_id, stages FROM search_log WHERE operation = 'search' ORDER BY at").all() as { grant_id: string; stages: string }[]).map((row) => ({
    grant_id: row.grant_id,
    check: (JSON.parse(row.stages) as { check?: unknown }).check,
  }));

async function searchOverMcp(f: AppFixture, claims: Record<string, unknown>): Promise<void> {
  const client = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign(claims, { aud: AUD.mcp }) });
  clients.push(client);
  const result = CallToolResultSchema.parse(await client.callTool({ name: "search_rules", arguments: { ...QUERY, detail: "full" } }));
  expect(result.isError).not.toBe(true);
}

describe("the check before quoting by caller kind, through the real routes (§5.4, slice G4)", () => {
  it("search_rules of an agent starts no check and logs its grant; a person's search_rules still checks", async () => {
    const { f, port } = await world();
    const agent = f.stores.ops.createGrant({ kind: "agent", auth: "access-agent", identity: "ci-reader", scopes: ["acme"], rights: ["read"], label: null, expiresInDays: 30 });
    const person = f.person("anna@example.org", ["acme"], ["read"]);
    await searchOverMcp(f, { common_name: "ci-reader" });
    expect(port.asked).toEqual([]);
    expect(logged(f)).toEqual([{ grant_id: agent.id, check: OFF }]);
    await searchOverMcp(f, { email: "anna@example.org" });
    expect(port.asked.flat().map((head) => head.sourceId)).toEqual([PAGE]);
    expect(logged(f)[1]).toMatchObject({ grant_id: person.id, check: { state: "ran" } });
  });

  it("POST /v1/search of a service still checks the passage heads", async () => {
    const { f, port } = await world();
    const { token, grant } = serviceBearer(f, ["acme"], ["read"]);
    const response = await f.app.request("/v1/search", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(QUERY) });
    expect(response.status).toBe(200);
    const body = SearchResponse.parse(await response.json());
    expect(port.asked.flat().map((head) => head.sourceId)).toEqual([PAGE]);
    expect(body.stages.check.state).toBe("ran");
    expect(body.bundles.flatMap((b) => (b.head.kind === "passage" ? [b.head.freshness.state] : []))).toEqual(["checked"]);
    expect(logged(f)).toMatchObject([{ grant_id: grant, check: { state: "ran" } }]);
  });
});
