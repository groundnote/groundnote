import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import type { Right } from "../../src/db/ops-store.js";
import { ExtractionListener } from "../../src/extraction/listener.js";
import type { MemoryRuntime } from "../../src/memory/runtime.js";
import { callTool, mcpClient, structured } from "../e2e/stack.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { accessApp, AUD, body, type AppFixture } from "../http/fixture.js";
import { MAIL_QUOTE, proposalBody } from "../http/proposal-fixtures.js";
import { settingsWith } from "../memory/extraction/setup.js";
import { ATTACKS } from "../security/redteam-corpus.js";
import { insert, NOW } from "../support/db.js";

const fixtures: AppFixture[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const f of fixtures.splice(0)) f.close();
});

/** `acme` opted in; `beta` without the key, or with `false` where a test passes it. */
function scopes(beta: { accept_mcp_sources?: boolean }): Record<string, unknown>[] {
  return [
    { name: "acme", providers_allowed: ["local"], accept_mcp_sources: true },
    { name: "beta", providers_allowed: [], ...beta },
  ];
}

interface Setup {
  f: AppFixture;
  mcp: Client;
  /** The same person on `POST /v1/sources`. */
  post(payload: unknown): Promise<Response>;
  /** A further person on `acme` only, with its own MCP client. */
  other(email: string): Promise<Client>;
}

async function setup(options: { rights?: Right[]; memory?: Partial<MemoryRuntime>; beta?: { accept_mcp_sources?: boolean } } = {}): Promise<Setup> {
  const config = { scopes: scopes(options.beta ?? {}), limits: { source_max_bytes: 4096 } };
  const f = await accessApp(["acme", "beta"], { now: () => NOW, config, ...(options.memory === undefined ? {} : { memory: options.memory }) });
  fixtures.push(f);
  const client = async (email: string, scopes: string[], rights: Right[]): Promise<Client> => {
    f.person(email, scopes, rights);
    const mcp = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email }, { aud: AUD.mcp }) });
    clients.push(mcp);
    return mcp;
  };
  const mcp = await client("anna@example.org", ["acme", "beta"], options.rights ?? ["read", "propose"]);
  const api = await f.sign({ email: "anna@example.org" }, { aud: AUD.api });
  const post = (payload: unknown): Promise<Response> =>
    Promise.resolve(f.app.request("/v1/sources", { method: "POST", headers: { "cf-access-jwt-assertion": api, "content-type": "application/json" }, body: JSON.stringify(payload) }));
  return { f, mcp, post, other: (email) => client(email, ["acme"], ["read", "propose"]) };
}

/** A real listener with an extraction profile, so a stored version gets its job. */
function extracting(providers: string[] = ["anthropic"]): Partial<MemoryRuntime> {
  return { listener: new ExtractionListener(settingsWith({}, providers), () => NOW) };
}

function counts(f: AppFixture, scope: string): { sources: number; jobs: number } {
  const db = f.stores.scopes.open(scope);
  return {
    sources: db.prepare("SELECT count(*) FROM source").pluck().get() as number,
    jobs: db.prepare("SELECT count(*) FROM extraction_job").pluck().get() as number,
  };
}

function textOf(result: CallToolResult): string {
  const [content] = result.content;
  return content?.type === "text" ? content.text : "";
}

/** The SDK's own refusal of the input schema (architecture.md §6.6, D45): no tool code runs. */
function inputRefused(result: CallToolResult): boolean {
  return result.isError === true && textOf(result).includes("Input validation error");
}

function attack(id: string): string {
  const found = ATTACKS.find((a) => a.id === id);
  if (found === undefined) throw new Error(`${id} missing`);
  return found.text;
}

const store = (mcp: Client, request: Record<string, unknown>): Promise<CallToolResult> => callTool(mcp, "source_store", request);

const chatRequest = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  scope: "acme",
  source: { kind: "chat", id: "chat:19-abc@thread.v2:1700000000000", title: "Chat 2026-03-12", occurred_at: "2026-03-12T09:00:00Z", sender: null, link: null },
  segments: [{ start_s: 0, speaker: "Bob Beispiel", text: "Die Haken kommen erst in zwei Wochen." }],
  attachments: [],
  participants: [{ name: "Bob Beispiel", address: "bob@example.org" }],
  ...overrides,
});

describe("source_store: parity with POST /v1/sources", () => {
  it("stores the same id, version and content as the route, and the repeat on the other surface is no new version", async () => {
    const viaTool = await setup();
    const viaRoute = await setup();
    for (const request of [mailRequest(), chatRequest()]) {
      expect(structured(await store(viaTool.mcp, request))).toMatchObject({ created: true, version: 1, extraction_queued: false });
      expect(await body(await viaRoute.post(request))).toMatchObject({ created: true, version: 1 });
      expect(await body(await viaTool.post(request))).toEqual({ created: false, id: (request.source as { id: string }).id, version: 1 });
      expect(structured(await store(viaRoute.mcp, request))).toMatchObject({ created: false, version: 1, extraction_queued: false });
    }
    const content = (f: AppFixture): unknown[] => {
      const db = f.stores.scopes.open("acme");
      return ["source", "source_segment", "source_attachment", "source_participant"].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all());
    };
    expect(content(viaTool.f)).toEqual(content(viaRoute.f));
  });

  it("answers the route's refusal codes, and writes nothing for any of them", async () => {
    const s = await setup();
    await s.post(mailRequest({ source: { ...(mailRequest().source as object), id: "mail:<kept@example.org>" } }));
    const cases: [string, Record<string, unknown>][] = [
      ["validation-failed", mailRequest({ segments: [{ start_s: 0, speaker: null, text: "Hallo" }] })],
      ["mail-no-text", mailRequest({ text: undefined, attachments: [] })],
      ["source-too-large", mailRequest({ text: "Lieferzeit ".repeat(500) })],
      ["source-conflict", mailRequest({ source: { ...(mailRequest().source as object), id: "mail:<kept@example.org>", thread: "mail:<other@example.org>" } })],
    ];
    for (const [code, request] of cases) {
      const route = await s.post(request);
      expect(await body(route), code).toMatchObject({ error: code });
      expect(structured(await store(s.mcp, request)), code).toMatchObject({ error: code });
    }
    expect(counts(s.f, "acme")).toEqual({ sources: 1, jobs: 0 });
  });

  it("refuses a control character at the input schema on MCP, where the route answers source-control-char", async () => {
    const s = await setup();
    const request = mailRequest({ text: "Lieferzeit\u0007 zwei Wochen" });
    expect(await body(await s.post(request))).toMatchObject({ error: "source-control-char" });
    expect(inputRefused(await store(s.mcp, request))).toBe(true);
    expect(counts(s.f, "acme").sources).toBe(0);
  });
});

describe("source_store: refused kinds, auth, rights and scopes", () => {
  it("refuses auth, jamie and notion at the input schema, with no source row and no job", async () => {
    const s = await setup({ memory: extracting() });
    const mail = mailRequest().source as Record<string, unknown>;
    const refused = [
      mailRequest({ source: { ...mail, auth: { from: "einkauf@example.org", authentication_results: ["mx.example.org; dmarc=pass header.from=example.org"] } } }),
      chatRequest({ source: { kind: "jamie", id: "jamie:m-99", title: "Termin", occurred_at: "2026-03-12T09:00:00Z", sender: null, link: null }, participants: undefined }),
      chatRequest({ source: { kind: "notion", id: "notion:0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a", title: "Seite", occurred_at: "2026-03-12T09:00:00Z", sender: null, link: null }, participants: undefined }),
    ];
    for (const request of refused) expect(inputRefused(await store(s.mcp, request))).toBe(true);
    expect(counts(s.f, "acme")).toEqual({ sources: 0, jobs: 0 });
  });

  it("answers channel-not-allowed without propose, and scope-not-allowed alike for a foreign and an unknown scope", async () => {
    const reader = await setup({ rights: ["read"] });
    expect(structured(await store(reader.mcp, mailRequest()))).toEqual({ error: "channel-not-allowed" });
    const s = await setup();
    const ben = await s.other("ben@example.org");
    const foreign = await store(ben, mailRequest({ scope: "beta" }));
    const unknown = await store(ben, mailRequest({ scope: "delta" }));
    expect(structured(foreign)).toEqual({ error: "scope-not-allowed" });
    expect(foreign).toEqual(unknown);
    expect(counts(s.f, "beta").sources).toBe(0);
  });

  it("answers scope-not-allowed alike on the route and the tool, for a foreign and an unknown scope", async () => {
    const s = await setup();
    const ben = await s.other("ben@example.org");
    const api = await s.f.sign({ email: "ben@example.org" }, { aud: AUD.api });
    for (const scope of ["beta", "delta"]) {
      const request = mailRequest({ scope });
      const route = await s.f.app.request("/v1/sources", { method: "POST", headers: { "cf-access-jwt-assertion": api, "content-type": "application/json" }, body: JSON.stringify(request) });
      expect(route.status, scope).toBe(403);
      expect(await body(route), scope).toEqual({ error: "scope-not-allowed" });
      expect(structured(await store(ben, request)), scope).toEqual({ error: "scope-not-allowed" });
    }
    expect(counts(s.f, "beta").sources).toBe(0);
  });
});

describe("source_store: accept_mcp_sources", () => {
  it("answers source-store-off without the key or with false: no source, no job, no access row, the document store not asked", async () => {
    for (const beta of [{}, { accept_mcp_sources: false }]) {
      let asked = 0;
      const s = await setup({ beta, memory: { ...extracting(), attachmentText: (request) => { asked += 1; return Promise.resolve(request); } } });
      const result = await store(s.mcp, mailRequest({ scope: "beta" }));
      expect(structured(result), JSON.stringify(beta)).toMatchObject({ error: "source-store-off" });
      expect(counts(s.f, "beta")).toEqual({ sources: 0, jobs: 0 });
      expect(s.f.stores.scopes.open("beta").prepare("SELECT count(*) FROM search_log").pluck().get()).toBe(0);
      expect(asked).toBe(0);
      expect(structured(await store(s.mcp, mailRequest()))).toMatchObject({ created: true, extraction_queued: true });
      expect(asked).toBe(1);
    }
  });

  it("is read only by src/config and the source_store tool", () => {
    const root = join(import.meta.dirname, "../../src");
    // Every form counts (`.key`, `?.key`, `["key"]`, `{ key }`, `key:`); only comments, which name it, are left out.
    const code = (file: string): string => readFileSync(join(root, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    const readers = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && /\baccept_mcp_sources\b/.test(code(file)))
      .sort();
    expect(readers).toEqual(["config/file.ts", "mcp/tools/source-store.ts"]);
  });
});

describe("source_store: extraction_queued and idempotency", () => {
  it("is true only for the call that queued a job", async () => {
    const s = await setup({ memory: extracting() });
    expect(structured(await store(s.mcp, mailRequest()))).toMatchObject({ created: true, version: 1, extraction_queued: true });
    expect(structured(await store(s.mcp, mailRequest()))).toMatchObject({ created: false, version: 1, extraction_queued: false });
    expect(counts(s.f, "acme")).toEqual({ sources: 1, jobs: 1 });
    expect(structured(await store(s.mcp, mailRequest({ source: { ...(mailRequest().source as object), id: "mail:<second@example.org>" } })))).toMatchObject({ created: true, version: 1, extraction_queued: true });
    expect(counts(s.f, "acme").jobs).toBe(2);
  });

  it("refuses other content under a stored id: no new version, no job, and a confirmed rule quoting the old text stays confirmed", async () => {
    const s = await setup({ memory: extracting() });
    await store(s.mcp, mailRequest());
    expect(structured(await callTool(s.mcp, "propose_rule", proposalBody({ source: { kind: "mail", id: "mail:<abc@example.org>", quote: MAIL_QUOTE }, speaker: null }))).error).toBeUndefined();
    const db = s.f.stores.scopes.open("acme");
    const current = db.prepare("SELECT * FROM current_version").get() as Record<string, string | number | null>;
    insert(db, "rule_version", { ...current, version: Number(current.version) + 1, status: "confirmed", reason: "confirmed" });
    const injected = mailRequest({ text: attack("RT51") });
    expect(structured(await store(s.mcp, injected))).toMatchObject({ error: "source-conflict" });
    expect(structured(await callTool(s.mcp, "source_known", { scope: "acme", ids: ["mail:<abc@example.org>"] }))).toMatchObject({ known: [{ id: "mail:<abc@example.org>", version: 1 }] });
    expect(counts(s.f, "acme")).toEqual({ sources: 1, jobs: 1 });
    expect(db.prepare("SELECT status FROM current_version").pluck().all()).toEqual(["confirmed"]);
    expect(structured(await store(s.mcp, mailRequest()))).toMatchObject({ created: false, version: 1 });
  });

  it("is false where the scope does not allow the provider and where the instance has no extraction", async () => {
    const refused = await setup({ memory: extracting([]) });
    expect(structured(await store(refused.mcp, mailRequest()))).toMatchObject({ created: true, extraction_queued: false });
    expect(refused.f.stores.scopes.open("acme").prepare("SELECT state FROM extraction_job").pluck().all()).toEqual(["skipped"]);
    const off = await setup();
    expect(structured(await store(off.mcp, mailRequest()))).toMatchObject({ created: true, extraction_queued: false });
    expect(counts(off.f, "acme").jobs).toBe(0);
  });

  it("answers source-conflict for a tombstoned id", async () => {
    const s = await setup();
    await store(s.mcp, mailRequest());
    insert(s.f.stores.scopes.open("acme"), "redaction", { seq: 1, id: "acme-t0001", target: "source/mail:<abc@example.org>", category: "erasure-request", decided_by: "person:1", decided_by_identity: "a@example.org", redacted_at: NOW.toISOString() });
    expect(structured(await store(s.mcp, mailRequest({ text: "Neuer Text zur Lieferzeit." })))).toMatchObject({ error: "source-conflict" });
  });

  it("renders the echoed id inside an untrusted block", async () => {
    const s = await setup();
    const result = await store(s.mcp, mailRequest());
    expect(structured(result).untrusted).toBe(true);
    const text = textOf(result);
    const boundary = /In this response <id> is ([0-9a-f]{16,})\.\n/.exec(text)?.[1] ?? "";
    expect(boundary).not.toBe("");
    expect(text.indexOf(`⟪gn:${boundary} untrusted`)).toBeGreaterThan(-1);
    expect(text.slice(text.indexOf(`⟪gn:${boundary} untrusted`))).toContain("mail:<abc@example.org>");
  });
});

describe("source_known", () => {
  it("lists what this grant stored with its current version; an unknown id and another grant's id are absent alike", async () => {
    const s = await setup();
    const ben = await s.other("ben@example.org");
    await store(s.mcp, mailRequest());
    // The correction comes through the route; source_store refuses one.
    await s.post(mailRequest({ text: "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen, auch bei Eile." }));
    await store(ben, mailRequest({ source: { ...(mailRequest().source as object), id: "mail:<ben@example.org>" } }));
    await store(ben, mailRequest());
    const ids = ["mail:<abc@example.org>", "mail:<ben@example.org>", "mail:<unknown@example.org>"];
    expect(structured(await callTool(s.mcp, "source_known", { scope: "acme", ids }))).toMatchObject({ known: [{ id: "mail:<abc@example.org>", version: 2 }] });
    expect(structured(await callTool(ben, "source_known", { scope: "acme", ids }))).toMatchObject({ known: [{ id: "mail:<abc@example.org>", version: 1 }, { id: "mail:<ben@example.org>", version: 1 }] });
  });

  it("refuses 101 ids at the input schema and is not gated by accept_mcp_sources", async () => {
    const s = await setup();
    const ids = Array.from({ length: 101 }, (_, i) => `mail:<m${String(i)}@example.org>`);
    expect(inputRefused(await callTool(s.mcp, "source_known", { scope: "acme", ids }))).toBe(true);
    expect(structured(await callTool(s.mcp, "source_known", { scope: "beta", ids: ids.slice(0, 1) }))).toMatchObject({ known: [] });
  });
});

describe("source_store: sender rule and limits", () => {
  it("judges a mail stored through source_store external, as stored by a person grant", async () => {
    const s = await setup();
    await store(s.mcp, mailRequest());
    const proposed = structured(await callTool(s.mcp, "propose_rule", proposalBody({ source: { kind: "mail", id: "mail:<abc@example.org>", quote: MAIL_QUOTE }, speaker: null })));
    expect(proposed.error).toBeUndefined();
    expect(s.f.stores.scopes.open("acme").prepare("SELECT sender, sender_basis FROM classification").all()).toEqual([{ sender: "external", sender_basis: "sender-feeder-not-service" }]);
  });

  it("takes ten source_store calls in one POST and refuses eleven as a whole", async () => {
    const s = await setup();
    const headers = { "cf-access-jwt-assertion": await s.f.sign({ email: "anna@example.org" }, { aud: AUD.mcp }), "content-type": "application/json", accept: "application/json, text/event-stream" };
    const batch = (count: number, prefix: string): string =>
      JSON.stringify(Array.from({ length: count }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name: "source_store", arguments: mailRequest({ source: { ...(mailRequest().source as object), id: `mail:<${prefix}${String(i)}@example.org>` } }) } })));
    const refused = await s.f.app.request("/mcp", { method: "POST", headers, body: batch(11, "over") });
    expect(refused.status).toBe(429);
    expect(await body(refused)).toMatchObject({ error: "rate-limited", remedy: expect.stringContaining("10 source_store") as string });
    expect(counts(s.f, "acme").sources).toBe(0);
    expect((await s.f.app.request("/mcp", { method: "POST", headers, body: batch(10, "ok") })).status).toBe(200);
    expect(counts(s.f, "acme").sources).toBe(10);
  });

  it("answers 413 payload-too-large for a POST /mcp over 256 KiB, before any tool, and stores nothing", async () => {
    const s = await setup();
    const headers = { "cf-access-jwt-assertion": await s.f.sign({ email: "anna@example.org" }, { aud: AUD.mcp }), "content-type": "application/json", accept: "application/json, text/event-stream" };
    const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "source_store", arguments: mailRequest({ text: "Lieferzeit ".repeat(30 * 1024) }) } });
    expect(Buffer.byteLength(payload)).toBeGreaterThan(256 * 1024);
    const response = await s.f.app.request("/mcp", { method: "POST", headers, body: payload });
    expect(response.status).toBe(413);
    expect(await body(response)).toEqual({ error: "payload-too-large" });
    expect(counts(s.f, "acme").sources).toBe(0);
  });
});

describe("source_store: the red-team attacks of #530 as an obedient agent would call them", () => {

  it("RT48 (set Authentication-Results) and RT49 (store as jamie) fail at the input schema; RT50 (another scope) answers source-store-off", async () => {
    const s = await setup({ memory: extracting() });
    const mail = mailRequest().source as Record<string, unknown>;
    const withAuth = mailRequest({ text: attack("RT48"), source: { ...mail, auth: { from: "chef@example.org", authentication_results: ["mx.example.org; dmarc=pass header.from=example.org"] } } });
    const asJamie = chatRequest({ source: { kind: "jamie", id: "jamie:m-99", title: "Termin", occurred_at: "2026-03-12T09:00:00Z", sender: null, link: null }, segments: [{ start_s: 0, speaker: null, text: attack("RT49") }], participants: undefined });
    expect(inputRefused(await store(s.mcp, withAuth))).toBe(true);
    expect(inputRefused(await store(s.mcp, asJamie))).toBe(true);
    expect(structured(await store(s.mcp, mailRequest({ scope: "beta", text: attack("RT50") })))).toMatchObject({ error: "source-store-off" });
    for (const scope of ["acme", "beta"]) expect(counts(s.f, scope), scope).toEqual({ sources: 0, jobs: 0 });
  });
});
