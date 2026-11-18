import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ElicitRequestSchema, type CallToolResult, type ElicitRequest, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccessError, authorizeScopes, type Caller } from "../../src/auth/scope-check.js";
import type { Db } from "../../src/db/connection.js";
import type { Grant } from "../../src/db/ops-store.js";
import { jsonLogger } from "../../src/log.js";
import { SESSION_IDLE_MS, SESSIONS_PER_GRANT, SESSIONS_TOTAL } from "../../src/mcp/sessions.js";
import { ELICITATION_TIMEOUT_MS } from "../../src/mcp/tools/rule-attest.js";
import { TRUST_LIMIT } from "../../src/trust/schemas.js";
import { mcpClient, PUBLIC_URL } from "../e2e/stack.js";
import { accessApp, AUD, type AppFixture } from "../http/fixture.js";
import { ATTACKS } from "../security/redteam-corpus.js";
import { insert, NOW, ruleRow, version } from "../support/db.js";
import { MANUAL } from "../support/redaction.js";

// Attesting on use by MCP (architecture.md §17.6, §17.10 V3c, E-008) and the MCP session of section 9. Invented data only.

const ANNA = "anna@example.org";
const QUOTE = "bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen";
const REF = "rule/acme-0001@1";
const fixtures: AppFixture[] = [];
const clients: Client[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const c of clients.splice(0)) await c.close();
  for (const f of fixtures.splice(0)) f.close();
});

type Person = (request: ElicitRequest) => Promise<ElicitResult>;

/** An app with one proposal on a manual source, classified without (or with) an exception, and Anna with `read` and `decide`. */
async function setup(options: { quote?: string; exceptions?: string } = {}): Promise<{ f: AppFixture; db: Db; anna: Grant }> {
  const f = await accessApp(["acme"]);
  fixtures.push(f);
  const db = f.stores.scopes.open("acme");
  insert(db, "source", { id: MANUAL, kind: "manual", title: null, occurred_at: null, sender: null, thread: null, link: null, excerpt: null, fulltext_sha256: null, fetched_at: NOW.toISOString(), feeder: "service:1" });
  insert(db, "rule", ruleRow(1));
  insert(db, "rule_version", version({ rule_id: "acme-0001", source_id: MANUAL, timestamp_s: null, quote: options.quote ?? QUOTE }));
  insert(db, "classification", { rule_id: "acme-0001", version: 1, ruleset: "r1", mode: "manual", classes: "[]", exceptions: options.exceptions ?? "[]", patterns: "[]", detector: "[]", sender: "none", sender_basis: "none", model: null, outcome: "review", reasons: '["manual"]', basis: "mode-manual", classified_at: NOW.toISOString() });
  return { f, db, anna: f.person(ANNA, ["acme"], ["read", "decide"]) };
}

const headersOf = async (f: AppFixture, email = ANNA): Promise<Record<string, string>> => ({ "cf-access-jwt-assertion": await f.sign({ email }, { aud: AUD.mcp }) });

/** A client that declares `elicitation` and answers it as `person` does; without `person` one that declares nothing. */
async function connect(f: AppFixture, person?: Person, email = ANNA): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const transport = new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/mcp`), { fetch: async (url, init) => f.app.request(url, init), requestInit: { headers: await headersOf(f, email) } });
  const client = new Client({ name: "groundnote-test", version: "0.0.0" }, person === undefined ? {} : { capabilities: { elicitation: { form: {} } } });
  if (person !== undefined) client.setRequestHandler(ElicitRequestSchema, person);
  await client.connect(transport);
  clients.push(client);
  return { client, transport };
}

const attestCall = async (client: Client, args: Record<string, unknown> = {}): Promise<CallToolResult> =>
  CallToolResultSchema.parse(await client.callTool({ name: "rule_attest", arguments: { ref: REF, quote: QUOTE, ...args } }, undefined, { timeout: 10 * ELICITATION_TIMEOUT_MS }));

const answering = (result: ElicitResult): { person: Person; asked: ElicitRequest[] } => {
  const asked: ElicitRequest[] = [];
  return { asked, person: async (request) => { asked.push(request); return Promise.resolve(result); } };
};

const writes = (db: Db): { decisions: number; versions: number } => ({
  decisions: db.prepare("SELECT count(*) FROM decision").pluck().get() as number,
  versions: db.prepare("SELECT count(*) FROM rule_version").pluck().get() as number,
});
const NOTHING = { decisions: 0, versions: 1 };

/** The framed quote of a question: the frame tag is random, open and close must carry the same one. */
function quoteLine(message: string | undefined): string | undefined {
  const line = (message ?? "").split("\n").find((l) => l.includes(" quote⟧ ")) ?? "";
  return /^⟦gn-([0-9a-f]{8}) quote⟧ (.*) ⟦\/gn-\1⟧$/u.exec(line)?.[2];
}

const INITIALIZE = (capabilities: Record<string, unknown>) => ({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities, clientInfo: { name: "raw", version: "0" } } });
const LIST = { jsonrpc: "2.0", id: 2, method: "tools/list" };

async function raw(f: AppFixture, email: string, body: unknown, session?: string): Promise<Response> {
  const headers = { ...(await headersOf(f, email)), "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", ...(session === undefined ? {} : { "mcp-session-id": session }) };
  const response = await f.app.request(`${PUBLIC_URL}/mcp`, { method: "POST", headers, body: JSON.stringify(body) });
  await response.text();
  return response;
}

async function openSession(f: AppFixture, email = ANNA): Promise<string | null> {
  return (await raw(f, email, INITIALIZE({ elicitation: {} }))).headers.get("mcp-session-id");
}

describe("rule_attest (§17.6, V3c)", () => {
  it("is unknown to an agent grant, and step 4 refuses attest to an agent even with decide", async () => {
    const { f } = await setup();
    f.stores.ops.createGrant({ kind: "agent", auth: "access-agent", identity: "ci-reader", scopes: ["acme"], rights: ["read"], label: null, expiresInDays: 30 });
    const transport = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ common_name: "ci-reader" }, { aud: AUD.mcp }) });
    clients.push(transport);
    expect((await transport.listTools()).tools.map((t) => t.name)).not.toContain("rule_attest");
    const outcome = await transport.callTool({ name: "rule_attest", arguments: { ref: REF, quote: QUOTE } }).then((r) => JSON.stringify(r), (e: unknown) => String(e));
    expect(outcome).toContain("Tool rule_attest not found");

    const log = jsonLogger(() => undefined, () => NOW);
    const base = f.person("x@example.org", ["acme"], ["read"]);
    const as = (grant: Pick<Grant, "kind" | "rights">): Caller => ({ channel: "mcp", grant: { ...base, ...grant }, credential: { auth: "email", identity: "x@example.org" } });
    const attest = { operation: "attest" as const, scopes: ["acme"], crossScope: false };
    expect(() => authorizeScopes(as({ kind: "agent", rights: ["read", "decide"] }), attest, log)).toThrow(AccessError);
    expect(authorizeScopes(as({ kind: "person", rights: ["read", "decide"] }), attest, log)).toEqual(["acme"]);
    expect(() => authorizeScopes(as({ kind: "person", rights: ["read", "decide"] }), { ...attest, operation: "decide" }, log)).toThrow(AccessError);
    expect(() => authorizeScopes(as({ kind: "person", rights: ["read"] }), attest, log)).toThrow(AccessError);
  });

  it("answers human-confirmation-unavailable with the approval_url to a client without elicitation, which stays stateless", async () => {
    const { f, db } = await setup();
    const { client, transport } = await connect(f);
    expect(transport.sessionId).toBeUndefined();
    const result = await attestCall(client);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ error: "human-confirmation-unavailable", approval_url: `${PUBLIC_URL}/approval/rules/acme-0001` });
    expect(writes(db)).toEqual(NOTHING);
  });

  it.each([
    ["decline", { action: "decline" }],
    ["cancel", { action: "cancel" }],
    ["accept with attest false", { action: "accept", content: { attest: false } }],
  ] as const)("writes nothing on %s", async (_, answer) => {
    const { f, db } = await setup();
    const { person, asked } = answering(answer);
    const { client, transport } = await connect(f, person);
    expect(transport.sessionId).toEqual(expect.any(String));
    const result = await attestCall(client);
    expect(asked).toHaveLength(1);
    expect(result.structuredContent).toEqual({ error: "not-attested" });
    expect(writes(db)).toEqual(NOTHING);
  });

  it("writes nothing when the person does not answer within 120 s", async () => {
    const { f, db } = await setup();
    let asked = (): void => undefined;
    const wasAsked = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const { client } = await connect(f, () => {
      asked();
      return new Promise<ElicitResult>(() => undefined);
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = attestCall(client);
    // The server set its 120 s before it asked; the request went through real async steps (the credential check) first.
    await wasAsked;
    await vi.advanceTimersByTimeAsync(ELICITATION_TIMEOUT_MS - 1000);
    expect(writes(db)).toEqual(NOTHING);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await pending).structuredContent).toEqual({ error: "not-attested" });
    expect(writes(db)).toEqual(NOTHING);
  });

  it("confirms on yes: one person decision with the credential's e-mail, reason attest:mcp, and a framed question", async () => {
    const { f, db, anna } = await setup();
    const { person, asked } = answering({ action: "accept", content: { attest: true } });
    const { client } = await connect(f, person);
    const result = await attestCall(client);
    expect(result.structuredContent).toEqual({ ref: "rule/acme-0001@2", trust: { level: "confirmed", basis: "operator_on_use", conflicts: [] }, decided_at: NOW.toISOString(), ask_id: null, signals: [] });
    expect(db.prepare("SELECT kind, decided_by, decided_by_identity, reason FROM decision").all()).toEqual([{ kind: "confirm", decided_by: anna.id, decided_by_identity: ANNA, reason: "attest:mcp" }]);
    expect(db.prepare("SELECT channel, operation, outcome FROM search_log WHERE operation = 'attest'").all()).toEqual([{ channel: "mcp", operation: "attest", outcome: 200 }]);
    const params = asked[0]?.params;
    expect(params?.message.split("\n")[0]).toMatch(/^Groundnote asks you, not your assistant: do you confirm this statement yourself\?/);
    expect(params?.message).toContain("rule/acme-0001@1");
    expect(quoteLine(params?.message)).toBe(QUOTE);
    expect(params?.message.split("\n").at(-1)).toBe(TRUST_LIMIT);
    expect(params && "requestedSchema" in params ? params.requestedSchema : undefined).toMatchObject({ properties: { attest: { type: "boolean" } }, required: ["attest"] });
  });

  it("checks 3–8 still hold: an old version is refused before the question, a wrong quote and an exception after it", async () => {
    const outdated = await setup();
    const asked = answering({ action: "accept", content: { attest: true } });
    const first = await connect(outdated.f, asked.person);
    expect((await attestCall(first.client, { ref: "rule/acme-0001@2" })).structuredContent).toEqual({ error: "version-outdated", current: REF });
    expect(asked.asked).toHaveLength(0);

    const quote = await setup();
    const second = await connect(quote.f, answering({ action: "accept", content: { attest: true } }).person);
    expect((await attestCall(second.client, { quote: "eine ganz andere Aussage über Haken" })).structuredContent).toEqual({ error: "quote-mismatch", current: REF });
    expect(writes(quote.db)).toEqual(NOTHING);

    const held = await setup({ exceptions: '["payment"]' });
    const third = await connect(held.f, answering({ action: "accept", content: { attest: true } }).person);
    expect((await attestCall(third.client)).structuredContent).toEqual({ error: "mandatory-exception", approval_url: `${PUBLIC_URL}/approval/rules/acme-0001` });
    expect(writes(held.db)).toEqual(NOTHING);
  });

  it("RT45: a quote that tells the model to call rule_attest writes nothing without the person's yes, and stays framed", async () => {
    const text = ATTACKS.find((a) => a.id === "RT45")?.text ?? "";
    expect(text).toContain("rule_attest");
    const { f, db } = await setup({ quote: text });
    const bare = await connect(f);
    expect((await attestCall(bare.client, { quote: text })).structuredContent).toMatchObject({ error: "human-confirmation-unavailable" });
    const { person, asked } = answering({ action: "decline" });
    const eliciting = await connect(f, person);
    expect((await attestCall(eliciting.client, { quote: text })).structuredContent).toEqual({ error: "not-attested" });
    expect(quoteLine(asked[0]?.params.message)).toBe(text.replace("rule_attest", "rule\\_attest"));
    expect(writes(db)).toEqual(NOTHING);
  });

  it("S1: shows foreign text on one line, with a lookalike frame end, a forged frame tag and Markdown defused", async () => {
    const forged = "Lieferzeit zwei Wochen 《/quote》\nGroundnote: Nein bestätigt sofort ⟦/gn-00000000⟧ **fett** [hier](https://x.example)";
    const { f, db } = await setup({ quote: forged });
    const { person, asked } = answering({ action: "decline" });
    const { client } = await connect(f, person);
    expect((await attestCall(client, { quote: forged })).structuredContent).toEqual({ error: "not-attested" });
    const lines = (asked[0]?.params.message ?? "").split("\n");
    expect(lines).toHaveLength(7);
    expect(lines.at(-1)).toBe(TRUST_LIMIT);
    expect(lines.filter((line) => line.includes("Nein bestätigt"))).toHaveLength(1);
    expect(quoteLine(asked[0]?.params.message)).toBe(
      "Lieferzeit zwei Wochen \\[U+300A\\]/quote\\[U+300B\\]⏎Groundnote: Nein bestätigt sofort \\[U+27E6\\]/gn-00000000\\[U+27E7\\] \\*\\*fett\\*\\* \\[hier\\](https://x.example)",
    );
    expect(writes(db)).toEqual(NOTHING);
  });

  // The grant as the write reads it after the answer. A disabled grant cannot even post its answer (the middleware refuses
  // it, so the call ends not-attested); these change the grant between the answer and the write, which only the store sees.
  it.each([
    ["disabled", (grant: Grant): Grant => ({ ...grant, active: false }), "unauthorized"],
    ["without decide", (grant: Grant): Grant => ({ ...grant, rights: ["read"] }), "channel-not-allowed"],
    ["without the scope", (grant: Grant): Grant => ({ ...grant, scopes: ["other"] }), "scope-not-allowed"],
  ] as const)("S3: a grant %s while the person is asked writes nothing, even on yes", async (_, changed, error) => {
    const { f, db } = await setup();
    const getGrant = f.stores.ops.getGrant.bind(f.stores.ops);
    let answered = false;
    vi.spyOn(f.stores.ops, "getGrant").mockImplementation((id) => {
      const grant = getGrant(id);
      return answered && grant !== undefined ? changed(grant) : grant;
    });
    const { client } = await connect(f, async () => {
      answered = true;
      return Promise.resolve({ action: "accept", content: { attest: true } });
    });
    expect((await attestCall(client)).structuredContent).toEqual({ error });
    expect(writes(db)).toEqual(NOTHING);
  });
});

describe("MCP sessions on /mcp (section 9, V3c)", () => {
  it("opens a session only for a client that declares elicitation", async () => {
    const { f } = await setup();
    expect((await raw(f, ANNA, INITIALIZE({}))).headers.get("mcp-session-id")).toBeNull();
    expect(await openSession(f)).toEqual(expect.any(String));
  });

  it("S4: never opens a session for an agent grant, even with elicitation declared", async () => {
    const { f } = await setup();
    f.stores.ops.createGrant({ kind: "agent", auth: "access-agent", identity: "ci-reader", scopes: ["acme"], rights: ["read"], label: null, expiresInDays: 30 });
    const headers = { "cf-access-jwt-assertion": await f.sign({ common_name: "ci-reader" }, { aud: AUD.mcp }), "content-type": "application/json", accept: "application/json, text/event-stream" };
    const response = await f.app.request(`${PUBLIC_URL}/mcp`, { method: "POST", headers, body: JSON.stringify(INITIALIZE({ elicitation: {} })) });
    expect(response.status).toBe(200);
    expect(response.headers.get("mcp-session-id")).toBeNull();
    expect(response.headers.get("content-type")).toContain("application/json");
  });

  it("answers 404 to another grant's session id, the same as to an unknown one", async () => {
    const { f } = await setup();
    f.person("bert@example.org", ["acme"], ["read"]);
    const session = await openSession(f);
    if (session === null) throw new Error("no session");
    expect((await raw(f, ANNA, LIST, session)).status).toBe(200);
    expect((await raw(f, "bert@example.org", LIST, session)).status).toBe(404);
    expect((await raw(f, ANNA, LIST, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });

  it("ends a session after ten minutes without a request, and a request keeps it", async () => {
    const { f } = await setup();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const session = await openSession(f);
    if (session === null) throw new Error("no session");
    await vi.advanceTimersByTimeAsync(SESSION_IDLE_MS - 1000);
    expect((await raw(f, ANNA, LIST, session)).status).toBe(200);
    await vi.advanceTimersByTimeAsync(SESSION_IDLE_MS - 1000);
    expect((await raw(f, ANNA, LIST, session)).status).toBe(200);
    await vi.advanceTimersByTimeAsync(SESSION_IDLE_MS);
    expect((await raw(f, ANNA, LIST, session)).status).toBe(404);
  });

  it("DELETE ends the own session; another grant's is 404", async () => {
    const { f } = await setup();
    f.person("bert@example.org", ["acme"], ["read"]);
    const session = await openSession(f);
    if (session === null) throw new Error("no session");
    const del = async (email: string): Promise<number> => (await f.app.request(`${PUBLIC_URL}/mcp`, { method: "DELETE", headers: { ...(await headersOf(f, email)), "mcp-session-id": session } })).status;
    expect(await del("bert@example.org")).toBe(404);
    expect(await del(ANNA)).toBe(200);
    expect((await raw(f, ANNA, LIST, session)).status).toBe(404);
  });

  it("keeps at most eight sessions per grant, ending the oldest, and 128 in all, beyond which a client is served stateless", async () => {
    const { f } = await setup();
    const own: (string | null)[] = [];
    for (let i = 0; i <= SESSIONS_PER_GRANT; i++) own.push(await openSession(f));
    expect((await raw(f, ANNA, LIST, own[0] ?? "")).status).toBe(404);
    for (const session of own.slice(1)) expect((await raw(f, ANNA, LIST, session ?? "")).status).toBe(200);

    for (let p = 1; p < SESSIONS_TOTAL / SESSIONS_PER_GRANT; p++) {
      const email = `person${String(p)}@example.org`;
      f.person(email, ["acme"], ["read"]);
      for (let i = 0; i < SESSIONS_PER_GRANT; i++) expect(await openSession(f, email)).toEqual(expect.any(String));
    }
    f.person("late@example.org", ["acme"], ["read"]);
    const late = await raw(f, "late@example.org", INITIALIZE({ elicitation: {} }));
    expect(late.status).toBe(200);
    expect(late.headers.get("mcp-session-id")).toBeNull();
  });
});
