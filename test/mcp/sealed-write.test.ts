import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Caller } from "../../src/auth/scope-check.js";
import { parseConfig } from "../../src/config/file.js";
import type { Grant, Right } from "../../src/db/ops-store.js";
import { RateLimiter } from "../../src/http/rate-limit.js";
import { encryptToRecipients } from "../../src/keys/age.js";
import { jsonLogger } from "../../src/log.js";
import { registerSealedWrite } from "../../src/mcp/tools/sealed-write.js";
import { NO_STAGES } from "../../src/search/search.js";
import { callTool, mcpClient } from "../e2e/stack.js";
import { seedEntity } from "../graph/support.js";
import { mcpWith, type McpHarness } from "../helpers/mcp-with.js";
import { accessApp, AUD, body, testMemory, type AppFixture } from "../http/fixture.js";
import { validConfig } from "../support/config.js";
import { insert, NOW } from "../support/db.js";
import { chainKeys, pinEpoch, strictSet, type ChainKeys } from "../support/sealed-chain.js";
import { CallerStore } from "../../src/sealed/caller-store.js";
import { WaitPlaces } from "../../src/sealed/release-requests.js";

// The MCP drafting tools of the sealed store (architecture.md §16.15 5d). Names, notes and values are invented.

const ANNA = "anna@example.org";
const BERTA = "berta@example.org";
const VALUE = "ERFUNDEN-MCP-WERT-5521";
const NOTE = "Erfundene Notiz zur Lohnabrechnung";
/** An invented value written as a field's name, lower case as a key would be. */
const KEY_VALUE = "erfunden-mcp-feldwert-6631";
const DAY = 24 * 60 * 60 * 1000;
const SEALED = {
  scopes: { acme: { tier: "standard" } },
  kinds: { "tax-id": { form: "value", min_tier: "strict", valid_until: true } },
  purposes: { "tax-filing": { basis: "art-6-1-c" } },
};
const TOOLS = ["sealed_create", "sealed_operation_propose"] as const;
/** The description of `sealed_create`, verbatim (§16.15 5d, S2 of its security review; the document sentence 5g). */
const CREATE_DESCRIPTION =
  "Seal one value, such as a tax id, for a subject in a scope; the answer is its metadata and never the value. " +
  "The version is stored pending with origin agent: it is not confirmed and nothing is released from it until a person confirms it. " +
  "A valid_until day is stated by the host and checked only by `groundnote sealed dates` on a machine with a pin. " +
  "A document is never sealed through MCP: a person seals it from its own file with `groundnote sealed create --file` or `POST /v1/sealed`. " +
  "Client blobs and signed days are not taken here. Never repeat the value in a reply, a proposal, a mail draft or a memory. " +
  "The subject must hold no secret: it is stored in plain text and comes back with the ref.";
const AT4 = /confirm|reject|revoke|review|decide|approve|archive|revert|redact|erase|purge|tombstone/;

let keys: ChainKeys;
beforeAll(async () => {
  keys = await chainKeys();
});

type Fixture = AppFixture & { entity: string };
const open: AppFixture[] = [];
const clients: Client[] = [];
const harnesses: McpHarness[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const h of harnesses.splice(0)) await h.close();
  for (const f of open.splice(0)) f.close();
});

/** A test app with Anna (read, sealed-write, sealed-release) on acme and beta, an active entity and a pinned strict head. */
async function app(sealed: unknown = SEALED): Promise<Fixture> {
  const f = await accessApp(["acme", "beta"], { config: { instance: "inst-a", ...(sealed === null ? {} : { sealed }) } });
  open.push(f);
  f.person(ANNA, ["acme", "beta"], ["read", "sealed-write", "sealed-release"]);
  const db = f.stores.scopes.open("acme");
  const entity = seedEntity(db, { name: "Erika Beispiel", type: "person", status: "active" });
  if (sealed !== null) await pinEpoch(db, keys, strictSet(keys, 1, { "tax-id": "strict" }));
  return Object.assign(f, { entity });
}

async function mcp(f: AppFixture, email = ANNA): Promise<Client> {
  const client = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email }, { aud: AUD.mcp }) });
  clients.push(client);
  return client;
}

async function api(f: AppFixture, method: string, path: string, payload?: unknown, email = ANNA): Promise<Response> {
  const init: RequestInit = { method, headers: { "cf-access-jwt-assertion": await f.sign({ email }, { aud: AUD.api }), "content-type": "application/json" } };
  if (payload !== undefined) init.body = JSON.stringify(payload);
  return f.app.request(path, init);
}

function create(f: Fixture, change: Record<string, unknown> = {}): Record<string, unknown> {
  return { scope: "acme", kind: "tax-id", subject: { type: "entity", ref: `entity/${f.entity}` }, value: VALUE, ...change };
}

function draft(ref: string, change: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scope: "acme", purpose: { code: "tax-filing", note: NOTE }, refs: [{ ref }], requesters: ["service:3"], sinks: ["endpoint:tax-office"],
    max_releases: 2, not_after: new Date(NOW.getTime() + DAY).toISOString(), ...change,
  };
}

function structured(result: CallToolResult): Record<string, unknown> {
  return result.structuredContent ?? {};
}

/** The code of an expected tool error, or the SDK's input error. */
function errorOf(result: CallToolResult): string {
  expect(result.isError).toBe(true);
  const code = structured(result).error;
  if (typeof code === "string") return code;
  const [part] = result.content;
  return part?.type === "text" && part.text.includes("Input validation error") ? "input" : `unexpected: ${JSON.stringify(result.content)}`;
}

async function sealed(client: Client, f: Fixture): Promise<string> {
  const result = await callTool(client, "sealed_create", create(f));
  expect(result.isError).not.toBe(true);
  return structured(result).ref as string;
}

function entityVersion(f: Fixture, version: number, change: Record<string, unknown>): void {
  insert(f.stores.scopes.open("acme"), "entity_version", {
    id: f.entity, type: "person", name: "Erika Beispiel", aliases: "[]", parent_id: null, valid_from: "2026-11-01", valid_to: null, evidence: null,
    changed_at: "2026-11-01T11:00:00Z", reason: "test", version, status: "active", change: "update", channel: "mcp", changed_by: "service:7", ...change,
  });
}

/** A ToolContext of the app's stores for an agent caller, so the scope check stands behind the tool on its own. */
function agentContext(f: AppFixture, grant: Grant): Parameters<typeof mcpWith>[0] {
  const config = parseConfig({ ...validConfig(), instance: "inst-a", sealed: SEALED });
  const log = jsonLogger((line) => f.logs.push(line), () => NOW);
  const caller: Caller = { channel: "mcp", grant, credential: { auth: grant.auth, identity: grant.identity } };
  const memory = testMemory({ config, ops: f.stores.ops, scopes: f.stores.scopes, feederSecrets: new Map(), env: {}, now: () => NOW, log });
  return { config, scopes: f.stores.scopes, log, now: () => NOW, version: "0", stages: NO_STAGES, quoteRefusals: new RateLimiter(60, () => NOW), caller, memory, sealEncrypt: encryptToRecipients, sshKeygen: "ssh-keygen" , callerStore: new CallerStore(30_000), releaseWaits: new WaitPlaces(), agentApplicationEmails: new Set(), ops: f.stores.ops };
}

describe("MCP sealed_create and sealed_operation_propose (§16.15 5d)", () => {
  it("serves both tools to a person, and no name matches AT4", async () => {
    const f = await app();
    const names = (await (await mcp(f)).listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining([...TOOLS]));
    for (const name of TOOLS) expect(name).not.toMatch(AT4);
  });

  it("stores the version pending with origin agent for a person grant, and its day as the host's word", async () => {
    const f = await app();
    const result = await callTool(await mcp(f), "sealed_create", create(f, { valid_until: "2030-01-31" }));
    expect(result.isError).not.toBe(true);
    expect(structured(result)).toMatchObject({
      contract: "groundnote-sealed/1", ref: "groundnote:sealed/acme/s0001@1", kind: "tax-id", form: "value", status: "pending", origin: "agent",
      confirmed: null, valid_until: "2030-01-31", subject: { type: "entity", ref: `entity/${f.entity}` },
    });
    const dates = await api(f, "GET", "/v1/sealed/dates?ref=groundnote:sealed/acme/s0001@1");
    expect(dates.status).toBe(200);
    expect(await body(dates)).toMatchObject({ origin: "agent", valid_until: "2030-01-31", dates: null });
  });

  it("refuses a document, a client blob and a signed statement by its strict input, and stores nothing", async () => {
    const f = await app();
    const client = await mcp(f);
    for (const change of [
      { file: "JVBERi0xLjcK", media_type: "application/pdf" },
      { document_date: "2026-01-31" },
      { blob: "YWdlLWVuY3J5cHRpb24=", sid: "s0001", epoch: 1, form: "value" },
      { dates_statement: "{}", dates_signature: "-----BEGIN SSH SIGNATURE-----" },
    ]) {
      expect(errorOf(await callTool(client, "sealed_create", create(f, change))), Object.keys(change).join()).toBe("input");
    }
    expect(f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM sealed_entry").get()).toEqual({ n: 0 });
  });

  it("leaves the value in no log line, access line, search_log row, tool error or MCP request log", async () => {
    const f = await app();
    const client = await mcp(f);
    const results = [
      await callTool(client, "sealed_create", create(f)),
      await callTool(client, "sealed_create", create(f, { subject: { type: "entity", ref: "entity/acme-e9999" } })),
      await callTool(client, "sealed_create", create(f, { value: VALUE.repeat(30) })),
      await callTool(client, "sealed_create", create(f, { note: VALUE })),
      await callTool(client, "sealed_create", create(f, { kind: VALUE })),
      // The scope check logs its refusal: a line the value must stay out of.
      await callTool(client, "sealed_create", create(f, { scope: "gamma" })),
    ];
    expect(results.map((result) => (result.isError === true ? errorOf(result) : "ok"))).toEqual(["ok", "sealed-subject-unknown", "input", "input", "input", "scope-not-allowed"]);
    const db = f.stores.scopes.open("acme");
    const rows = db.prepare("SELECT * FROM search_log").all() as { operation: string; outcome: number; refs: string }[];
    expect(rows.map((row) => [row.operation, row.outcome, row.refs])).toEqual([["seal", 201, '["sealed/acme/s0001@1"]'], ["seal", 404, "[]"]]);
    const seen = JSON.stringify([results, f.logs, rows]);
    expect(f.logs.length).toBeGreaterThan(0);
    expect(seen).not.toContain(VALUE);
    expect(seen).not.toContain(Buffer.from(VALUE, "utf8").toString("base64"));

    // The residual of §16.15 5d: a value sent as a field's name comes back in the SDK's input error to the caller that
    // sent it, and reaches no log line, access line or search_log row.
    const asKey = await callTool(client, "sealed_create", create(f, { [KEY_VALUE]: "x" }));
    expect(errorOf(asKey)).toBe("input");
    expect(JSON.stringify(asKey.content)).toContain(KEY_VALUE);
    expect(db.prepare("SELECT count(*) AS n FROM search_log").get()).toEqual({ n: 2 });
    expect(JSON.stringify([f.logs, db.prepare("SELECT * FROM search_log").all()])).not.toContain(KEY_VALUE);
  });

  it("answers the store's codes as the route does: an entity's type only to a grant with read", async () => {
    const f = await app();
    f.person(BERTA, ["acme"], ["sealed-write"]);
    const department = seedEntity(f.stores.scopes.open("acme"), { name: "Vertrieb", type: "department", status: "active" });
    const subject = { type: "entity", ref: `entity/${department}` };
    for (const [email, code] of [[BERTA, "sealed-subject-unknown"], [ANNA, "sealed-subject-type"]] as const) {
      const route = await api(f, "POST", "/v1/sealed", create(f, { subject }), email);
      expect((await body(route)).error).toBe(code);
      expect(errorOf(await callTool(await mcp(f, email), "sealed_create", create(f, { subject })))).toBe(code);
    }
  });

  it("checks in the order of every MCP tool: the input, sealed-off, the right and the scope, sealed-scope-off", async () => {
    const off = await app(null);
    const offClient = await mcp(off);
    expect(errorOf(await callTool(offClient, "sealed_create", create(off, { scope: "gamma" })))).toBe("sealed-off");
    expect(errorOf(await callTool(offClient, "sealed_operation_propose", draft("groundnote:sealed/gamma/s0001")))).toBe("sealed-off");
    expect(errorOf(await callTool(offClient, "sealed_create", create(off, { value: "" })))).toBe("input");

    const f = await app();
    const client = await mcp(f);
    expect(errorOf(await callTool(client, "sealed_create", create(f, { scope: "gamma" })))).toBe("scope-not-allowed");
    expect(errorOf(await callTool(client, "sealed_create", create(f, { scope: "beta" })))).toBe("sealed-scope-off");
    expect(errorOf(await callTool(client, "sealed_operation_propose", draft("groundnote:sealed/gamma/s0001", { scope: "gamma" })))).toBe("scope-not-allowed");
    expect(errorOf(await callTool(client, "sealed_operation_propose", draft("groundnote:sealed/beta/s0001", { scope: "beta" })))).toBe("sealed-scope-off");

    f.person(BERTA, ["acme"], ["read"] satisfies Right[]);
    const reader = await mcp(f, BERTA);
    expect(errorOf(await callTool(reader, "sealed_create", create(f, { valid_until: "31.01.2030" })))).toBe("input");
    expect(errorOf(await callTool(reader, "sealed_create", create(f)))).toBe("channel-not-allowed");
    expect(errorOf(await callTool(reader, "sealed_operation_propose", draft("groundnote:sealed/acme/s0001", { max_releases: 0 })))).toBe("input");
    expect(errorOf(await callTool(reader, "sealed_operation_propose", draft("groundnote:sealed/acme/s0001")))).toBe("channel-not-allowed");
    expect(errorOf(await callTool(client, "sealed_operation_propose", draft("groundnote:sealed/acme/s0009")))).toBe("sealed-unknown");
  });

  it("drafts the route's operation but answers without labels, for a ref with a confirmed name, a sealed_label and named", async () => {
    const f = await app();
    const client = await mcp(f);
    const ref = await sealed(client, f);
    insert(f.stores.scopes.open("acme"), "sealed_version_subject", { entry_id: "acme-s0001", n: 1, seq: 2, subject_type: "entity", subject_ref: `entity/${f.entity}`, subject_label: "Erika Muster", by: "person:1", at: "2026-11-01T11:00:00Z" });
    entityVersion(f, 3, { name: "Erika Muster" });
    entityVersion(f, 4, { name: "Erika Beispiel", change: "revert", channel: "approval", changed_by: "person:1", changed_at: "2026-11-01T12:00:00Z" });

    const route = await api(f, "POST", "/v1/sealed/operations", draft(ref));
    expect(route.status).toBe(201);
    const routed = (await body(route)) as { op: string; refs: Record<string, unknown>[]; scope: string; not_after: string; created_at: string };
    expect(routed.refs[0]).toMatchObject({ subject_label: "Erika Muster", sealed_label: "Erika Beispiel", named: { by: "service:7" } });

    const result = await callTool(client, "sealed_operation_propose", draft(ref));
    expect(result.isError).not.toBe(true);
    const answer = structured(result);
    expect(answer.op).toMatch(/^op-[a-z0-9]{12}$/);
    const unlabelled = routed.refs.map(({ ref: r, kind, subject }) => ({ ref: r, kind, subject }));
    expect(answer).toMatchObject({ scope: "acme", refs: unlabelled, not_after: routed.not_after, created_at: routed.created_at });
    // Beside the view only the markers every MCP answer carries (`annotateForeign`, §9).
    expect(Object.keys(answer).sort()).toEqual(["created_at", "not_after", "op", "refs", "scope", "untrusted"]);
    // A sealed ref is server text since 5e (S3.5), so a ref entry of only server text carries no `untrusted`.
    expect(Object.keys((answer.refs as Record<string, unknown>[])[0] ?? {}).sort()).toEqual(["kind", "ref", "signals", "subject"]);
    const seen = JSON.stringify(result);
    for (const label of ["Erika Muster", "Erika Beispiel", "subject_label", "sealed_label", "named", NOTE]) expect(seen, label).not.toContain(label);

    // The signed bytes keep the labels: the statement stored for the MCP draft equals the route's but for op and created_at.
    const statementOf = async (op: string): Promise<Record<string, unknown>> =>
      JSON.parse(((await body(await api(f, "GET", `/v1/sealed/operations/${op}?scope=acme`))) as { statement: string }).statement) as Record<string, unknown>;
    expect(await statementOf(answer.op as string)).toEqual({ ...(await statementOf(routed.op)), op: answer.op });

    f.person(BERTA, ["acme"], ["sealed-release"]);
    const blind = await callTool(await mcp(f, BERTA), "sealed_operation_propose", draft(ref));
    const blindRefs = structured(blind).refs as Record<string, unknown>[];
    expect(blindRefs).toMatchObject([{ ref }]);
    expect(Object.keys(blindRefs[0] ?? {}).sort()).toEqual(["ref", "signals"]);
    const rows = f.stores.scopes.open("acme").prepare("SELECT refs FROM search_log WHERE operation = 'draft_operation'").pluck().all();
    expect(rows).toEqual(["[]", "[]", "[]"]);
  });

  it("says that a draft needs a signature and that a document goes through the CLI, never MCP", async () => {
    const f = await app();
    const { tools } = await (await mcp(f)).listTools();
    const propose = tools.find((tool) => tool.name === "sealed_operation_propose");
    expect(propose?.description).toContain("A draft has no effect until a person signs it with `groundnote sealed op sign`.");
    const create = tools.find((tool) => tool.name === "sealed_create");
    expect(create?.description).toBe(CREATE_DESCRIPTION);
    expect(create?.name).not.toMatch(AT4);
  });

  it("refuses an agent grant by its right: not served, and channel-not-allowed behind the tool", async () => {
    const f = await app();
    // An agent grant holds `read` only (§5.4, the ops store's check), so both tools fail its right.
    const grant = f.stores.ops.createGrant({ kind: "agent", auth: "access-agent", identity: "ci-writer", scopes: ["acme"], rights: ["read"], label: null, expiresInDays: 30 });
    const agent = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ common_name: "ci-writer" }, { aud: AUD.mcp }) });
    clients.push(agent);
    const names = (await agent.listTools()).tools.map((tool) => tool.name);
    for (const name of TOOLS) expect(names).not.toContain(name);

    const h = await mcpWith(agentContext(f, grant), [registerSealedWrite]);
    harnesses.push(h);
    expect(errorOf(await h.call("sealed_create", create(f)))).toBe("channel-not-allowed");
    expect(errorOf(await h.call("sealed_operation_propose", draft("groundnote:sealed/acme/s0001")))).toBe("channel-not-allowed");
    expect(f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM sealed_entry").get()).toEqual({ n: 0 });
  });
});
