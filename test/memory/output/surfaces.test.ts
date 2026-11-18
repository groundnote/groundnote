import type { MemoryRuntime } from "../../../src/memory/runtime.js";
import { testMemory } from "../../http/fixture.js";
import { createHmac } from "node:crypto";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../../../src/config/file.js";
import { FakeEntryReadPort, FakeEntryStatePort, FakeHandoffConnector, FakeKnowledgeReadPort } from "../../../src/contracts/fakes/index.js";
import { KnowledgePage, MCP_ANSWER_MAX_CHARS, OpenItems, Timeline, type EntryLine } from "../../../src/contracts/output.js";
import { HandoffService } from "../../../src/handoff/service.js";
import { ApiError } from "../../../src/http/errors.js";
import { registerClickupEvents } from "../../../src/http/routes/events-clickup.js";
import { RateLimiter } from "../../../src/http/rate-limit.js";
import { encryptToRecipients } from "../../../src/keys/age.js";
import { jsonLogger } from "../../../src/log.js";
import type { ToolContext } from "../../../src/mcp/context.js";
import { resultChars } from "../../../src/mcp/tools/entity-knowledge.js";
import { NO_STAGES } from "../../../src/search/search.js";
import { FakeClickup, TOKEN } from "./fake-clickup.js";
import { validFixture } from "../../fixtures/contracts/index.js";
import { graphFixture, seedEntity } from "../../graph/support.js";
import { accessApp, type AppFixture } from "../../http/fixture.js";
import { serviceBearer } from "../../http/proposal-fixtures.js";
import { mcpCaller, mcpWith, type McpHarness } from "../../helpers/mcp-with.js";
import { validConfig } from "../../support/config.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../../support/db.js";
import { CallerStore } from "../../../src/sealed/caller-store.js";
import { WaitPlaces } from "../../../src/sealed/release-requests.js";

const page = validFixture("output/knowledge-page", "page", KnowledgePage);
const items = validFixture("output/open-items", "everything", OpenItems);
const history = validFixture("output/timeline", "mixed", Timeline);
const ENTITY = page.entity.replace("entity/", "");

/** The structured result without the `untrusted` and `signals` markers the MCP layer adds. */
function plain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => k !== "untrusted" && k !== "signals").map(([k, v]) => [k, plain(v)]));
}

const stores: Stores[] = [];
const harnesses: McpHarness[] = [];
const fixtures: AppFixture[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.close();
  for (const s of stores.splice(0)) closeStores(s);
  for (const f of fixtures.splice(0)) f.close();
});

function knowledge(big = false): FakeKnowledgeReadPort {
  const port = new FakeKnowledgeReadPort(items, history);
  const line = (n: number): EntryLine => ({ ...(page.sections.facts.items[0] ?? ({} as EntryLine)), ref: `rule/acme-${String(n).padStart(4, "0")}@1`, kind: "fact", statement: `${"Ein langer Satz über die Lieferzeit der schwarzen Haken. ".repeat(8)}${String(n)}`.slice(0, 500) });
  const facts = big ? { items: Array.from({ length: 200 }, (_, i) => line(i + 1)), total: 200, truncated: false } : page.sections.facts;
  port.putPage("acme", { ...page, sections: { ...page.sections, facts } });
  return port;
}

async function tools(port: FakeKnowledgeReadPort, scopes = ["acme"]): Promise<{ h: McpHarness; s: Stores }> {
  const s = openStores(tempDir());
  stores.push(s);
  s.scopes.create("acme");
  s.scopes.create("beta");
  const grant = s.ops.createGrant({ kind: "person", auth: "email", identity: "anna@example.org", scopes, rights: ["read"], label: null });
  const config = parseConfig(validConfig());
  const log = jsonLogger(() => undefined, () => NOW);
  const memory = testMemory({ config, ops: s.ops, scopes: s.scopes, feederSecrets: new Map(), env: {}, now: () => NOW, log }, { knowledge: port });
  const ctx: ToolContext = { config, scopes: s.scopes, log, now: () => NOW, version: "0", stages: NO_STAGES, quoteRefusals: new RateLimiter(60, () => NOW), caller: mcpCaller(grant), memory, sealEncrypt: encryptToRecipients, sshKeygen: null , callerStore: new CallerStore(30_000), releaseWaits: new WaitPlaces(), agentApplicationEmails: new Set(), ops: s.ops };
  const h = await mcpWith(ctx);
  harnesses.push(h);
  return { h, s };
}

describe("MCP tools entity_knowledge, timeline, open_items (docs/memory.md §9)", () => {
  it("answer within the budget, log one access row, and frame foreign text", async () => {
    const { h, s } = await tools(knowledge());
    const answer = await h.call("entity_knowledge", { id: ENTITY });
    expect(answer.isError).not.toBe(true);
    expect(KnowledgePage.parse(plain(answer.structuredContent)).entity).toBe(page.entity);
    expect(answer.content[0]?.type === "text" ? answer.content[0].text : "").toContain("untrusted");
    expect(OpenItems.parse(plain((await h.call("open_items", { scope: "acme" })).structuredContent)).commitments.total).toBe(items.commitments.total);
    expect(Timeline.parse(plain((await h.call("timeline", { entity: ENTITY })).structuredContent)).items.length).toBe(history.items.length);
    const operations = s.scopes.open("acme").prepare("SELECT operation, outcome FROM search_log ORDER BY at, rowid").all();
    expect(operations).toEqual([{ operation: "read_knowledge", outcome: 200 }, { operation: "read_open", outcome: 200 }, { operation: "read_timeline", outcome: 200 }]);
  });

  it("cuts a large page to the budget and says so", async () => {
    const { h } = await tools(knowledge(true));
    const answer = await h.call("entity_knowledge", { id: ENTITY });
    const value = KnowledgePage.parse(plain(answer.structuredContent));
    expect(resultChars(value)).toBeLessThanOrEqual(MCP_ANSWER_MAX_CHARS);
    expect(value.sections.facts).toMatchObject({ total: 200, truncated: true });
    expect(value.coverage).not.toBe("covered");
  });

  it("refuses a scope outside the grant before asking the port, and answers not-found for no page", async () => {
    const { h } = await tools(knowledge());
    expect((await h.call("entity_knowledge", { id: "beta-e0001" })).structuredContent).toMatchObject({ error: "scope-not-allowed" });
    expect((await h.call("open_items", { scope: "acme", person: "beta-e0001" })).isError).toBe(true);
    expect((await h.call("entity_knowledge", { id: "acme-e0999" })).structuredContent).toMatchObject({ error: "not-found" });
  });
});

describe("HTTP routes (docs/memory.md §9, D273)", () => {
  async function app(memory: Partial<MemoryRuntime> = {}): Promise<AppFixture> {
    const f = await accessApp(["acme", "beta"], { memory: { knowledge: knowledge(), ...memory } });
    fixtures.push(f);
    return f;
  }

  it("serve page, timeline and open items in full form to a reading grant, and refuse another scope", async () => {
    const f = await app();
    const { token } = serviceBearer(f, ["acme"], ["read"]);
    const get = (path: string) => f.app.request(path, { headers: { authorization: `Bearer ${token}` } });
    expect(KnowledgePage.parse(await (await get(`/v1/entities/${ENTITY}/knowledge`)).json()).entity).toBe(page.entity);
    expect((await get(`/v1/timeline?entity=${ENTITY}&from=2026-01-01`)).status).toBe(200);
    expect((await get("/v1/open?scope=acme&handoff=pending")).status).toBe(200);
    expect((await get("/v1/open?scope=beta")).status).toBe(403);
    expect((await get("/v1/entities/acme-e0999/knowledge")).status).toBe(404);
    expect((await get("/v1/open?scope=acme&limit=0")).status).toBe(400);
  });

  it("takes a report only with the right handoff and only for a confirmed commitment", async () => {
    const entries = new FakeEntryReadPort();
    const commitment: EntryLine = { ref: "rule/acme-0001@1", kind: "commitment", statement: "Bernd schickt die Preisliste.", said_at: "2026-03-12T09:00:00.000Z", source_kind: "mail", origin: "person-confirmed", recheck: false, corroborated_by: 0, via: null, trust: { level: "confirmed", basis: "person", conflicts: [] } };
    entries.add("acme", { line: commitment, details: null, reading: null, speaker: null, sourceTitle: null });
    const reports: unknown[] = [];
    const port = { report: (...args: unknown[]) => Promise.resolve(void reports.push(args)) } as unknown as HandoffService;
    const f = await app({ handoff: port, entries });
    const post = (token: string, body: unknown) => f.app.request("/v1/handoff/report", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const writer = serviceBearer(f, ["acme"], ["handoff"]).token;
    const reader = serviceBearer(f, ["acme"], ["read"]).token;
    const body = { scope: "acme", entry: "rule/acme-0001@1", system: "clickup", external_ref: "86c00001" };
    expect((await post(reader, body)).status).toBe(403);
    expect((await post(writer, { ...body, entry: "rule/acme-0002@1" })).status).toBe(404);
    expect((await post(writer, { ...body, entry: "rule/beta-0001@1" })).status).toBe(403);
    expect((await post(writer, body)).status).toBe(200);
    expect(reports).toEqual([["acme", "rule/acme-0001@1", { system: "clickup", ref: "86c00001" }]]);
  });
});

describe("ClickUp status events (docs/memory.md §8)", () => {
  const SECRET = "clickup-hook-secret";
  const config = parseConfig({
    ...validConfig(),
    connectors: [{ id: "acme-tasks", kind: "handoff", system: "clickup", scope: "acme", list: "901", space: "77", list_name: "Tasks", key_field: "cf-key", token_env: "GROUNDNOTE_CONNECTOR_CLICKUP_ACME", status_map: { complete: "done" }, webhook_secret_env: "GROUNDNOTE_CONNECTOR_CLICKUP_ACME_HOOK" }],
  });
  const env: Record<string, string> = { GROUNDNOTE_CONNECTOR_CLICKUP_ACME: TOKEN, GROUNDNOTE_CONNECTOR_CLICKUP_ACME_HOOK: SECRET };

  it("reads the task fresh after a valid signature and sets the mapped state; a bad signature is 401", async () => {
    const f = graphFixture();
    seedEntity(f.db, { name: "Bernd", type: "person" });
    const api = new FakeClickup();
    api.tasks.push({ id: "task-1", name: "t", list: "901", status: "complete", due_date: null, fields: {}, assignees: [] });
    const state = new FakeEntryStatePort();
    const entries = new FakeEntryReadPort();
    const commitment: EntryLine = { ref: "rule/acme-0001@1", kind: "commitment", statement: "Bernd schickt die Preisliste.", said_at: "2026-03-12T09:00:00.000Z", source_kind: "mail", origin: "person-confirmed", recheck: false, corroborated_by: 0, via: null, trust: { level: "confirmed", basis: "person", conflicts: [] } };
    entries.add("acme", { line: commitment, details: { debtor: "entity/acme-e0001", creditor: null, due: "none", due_basis: "stated", state: "open", handoff: null }, reading: null, speaker: null, sourceTitle: null });
    const connector = new FakeHandoffConnector();
    const service = new HandoffService({ scopes: f.stores.scopes, entries, state, now: () => NOW, target: () => ({ id: "acme-tasks", system: "clickup", connector, statusMap: { complete: "done" } }) });
    expect((await service.handoff("acme", "rule/acme-0001@1")).outcome).toBe("created");
    const app = new Hono();
    app.onError((error, c) => (error instanceof ApiError ? c.json({ error: error.code }, error.status) : c.json({ error: "internal" }, 500)));
    registerClickupEvents(app, { config, secret: (name) => env[name], fetch: api.fetch, handoff: service, now: () => NOW, log: jsonLogger(() => undefined, () => NOW) });
    const body = JSON.stringify({ event: "taskStatusUpdated", task_id: "task-1", history_items: [{ after: { status: "open" } }] });
    const send = (signature: string, path = "/v1/events/clickup/acme-tasks") => app.request(path, { method: "POST", headers: { "x-signature": signature, "content-type": "application/json" }, body });
    expect((await send("0".repeat(64))).status).toBe(401);
    expect((await send("not-hex")).status).toBe(401);
    expect((await send(createHmac("sha256", SECRET).update(body).digest("hex"), "/v1/events/clickup/other")).status).toBe(404);
    expect((await send(createHmac("sha256", SECRET).update(body).digest("hex"))).status).toBe(204);
    expect(state.changes.map((c) => c.state)).toEqual(["handed-off:clickup:task-1", "done"]);
  });
});
