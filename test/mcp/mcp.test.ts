import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import type { Right } from "../../src/db/ops-store.js";
import { SEARCH_RULES_DESCRIPTION } from "../../src/mcp/tools/search-rules.js";
import { TRUST_LIMIT } from "../../src/trust/schemas.js";
import { CompactSearchResponse } from "../../src/search/schemas.js";
import { accessApp, AUD, body, CHALLENGE, devApp, devEnv, PUBLIC_URL, type AppFixture } from "../http/fixture.js";
import { proposalBody, storeSources } from "../http/proposal-fixtures.js";
import { UNAUTHORIZED_REMEDY } from "../../src/http/errors.js";

const TOOLS = [
  "entity_create",
  "entity_knowledge",
  "entity_move",
  "entity_path",
  "entity_resolve",
  "entity_tree",
  "entity_update",
  "link_list",
  "link_propose",
  "open_items",
  "open_proposals",
  "propose_rule",
  "provenance",
  "read_rule",
  "rule_ask_operator",
  "rule_attest",
  "rule_retract",
  "scopes",
  "sealed_create",
  "sealed_list",
  "sealed_operation_propose",
  "sealed_release",
  "sealed_release_status",
  "sealed_resolve",
  "search_rules",
  "source_known",
  "source_store",
  "timeline",
  "trust_weekly",
];
const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } },
};

const fixtures: AppFixture[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const f of fixtures.splice(0)) f.close();
});

async function access(): Promise<AppFixture> {
  const f = await accessApp();
  fixtures.push(f);
  return f;
}

/** A person grant on `scopes` and its MCP-audience JWT header. */
async function person(f: AppFixture, scopes = ["acme"], rights: Right[] = ["read", "propose"]): Promise<Record<string, string>> {
  f.person("anna@example.org", scopes, rights);
  return { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.mcp }) };
}

async function connect(f: AppFixture, headers: Record<string, string>): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/mcp`), {
    fetch: async (url, init) => f.app.request(url, init),
    requestInit: { headers },
  });
  const client = new Client({ name: "groundnote-test", version: "0.0.0" });
  await client.connect(transport);
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  return CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
}

/** Successful results carry the framed text (F4); errors the JSON of their code. */
function structured(result: CallToolResult): Record<string, unknown> {
  expect(result.content).toHaveLength(1);
  const [content] = result.content;
  const text = content?.type === "text" ? content.text : "";
  expect(text.startsWith("{") ? text : "framed").toBe(result.isError === true ? JSON.stringify(result.structuredContent) : "framed");
  if (result.structuredContent === undefined) throw new Error("tool result without structuredContent");
  return result.structuredContent;
}

function expectToolError(result: CallToolResult, code: string): void {
  expect(result.isError).toBe(true);
  expect(structured(result)).toEqual({ error: code });
}

async function postRaw(f: AppFixture, headers: Record<string, string>, payload: unknown = INITIALIZE): Promise<Response> {
  return f.app.request("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(payload),
  });
}

function logRows(f: AppFixture): { channel: string; operation: string; outcome: number }[] {
  return f.stores.scopes.open("acme").prepare("SELECT channel, operation, outcome FROM search_log ORDER BY rowid").all() as {
    channel: string;
    operation: string;
    outcome: number;
  }[];
}

describe("MCP server", () => {
  it("initializes as groundnote and lists exactly the ten core, eight graph, three knowledge, six sealed and two source tools (29, AT4)", async () => {
    const f = await access();
    const client = await connect(f, await person(f));
    expect(client.getServerVersion()?.name).toBe("groundnote");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(TOOLS);
    for (const tool of tools) expect(tool.name).not.toMatch(/confirm|reject|revoke|review|decide|approve/);
    expect(tools.find((t) => t.name === "search_rules")?.description).toBe(SEARCH_RULES_DESCRIPTION);
    expect(SEARCH_RULES_DESCRIPTION.endsWith(` ${TRUST_LIMIT}`)).toBe(true);
    expect(SEARCH_RULES_DESCRIPTION.slice(0, -TRUST_LIMIT.length - 1).split(". ")).toHaveLength(6);
  });

  it("accepts the dev MCP bearer in dev-token mode", async () => {
    const env = devEnv();
    const f = devApp(env);
    fixtures.push(f);
    f.person("dev@example.org");
    const client = await connect(f, { authorization: `Bearer ${env.GROUNDNOTE_DEV_MCP_TOKEN ?? ""}` });
    expect((await client.listTools()).tools).toHaveLength(TOOLS.length);
  });

  it("returns no possible_duplicates to a propose-only person", async () => {
    const f = await access();
    storeSources(f, "acme", f.person("anna@example.org", ["acme"], ["propose"]).id);
    const client = await connect(f, { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.mcp }) });
    structured(await call(client, "propose_rule", proposalBody()));
    const second = structured(await call(client, "propose_rule", proposalBody({ statement: "Black hooks need a delivery time check first." })));
    expect(second).toMatchObject({ ref: "rule/acme-0002@1", possible_duplicates: [] });
  });

  it("proposes a rule, lists it with its approval link and finds it by search", async () => {
    const f = await access();
    storeSources(f);
    const client = await connect(f, await person(f));

    const created = structured(await call(client, "propose_rule", proposalBody()));
    expect(created).toMatchObject({
      ref: "rule/acme-0001@1",
      status: "proposed",
      quote_check: { checked: true },
      approval_url: `${PUBLIC_URL}/approval/rules/acme-0001`,
    });
    const reason = f.stores.scopes.open("acme").prepare("SELECT reason FROM rule_version").get() as { reason: string };
    expect(reason.reason).toBe("proposed via mcp");

    const open = structured(await call(client, "open_proposals", { scope: "acme" }));
    expect(open).toMatchObject({
      scope: "acme",
      proposals: [{ ref: "rule/acme-0001@1", approval_url: `${PUBLIC_URL}/approval/rules/acme-0001` }],
    });

    const found = CompactSearchResponse.parse(
      structured(
        await call(client, "search_rules", { scopes: ["acme"], text: "schwarze Haken Lieferzeit", include_proposals: true }),
      ),
    );
    expect(found.stages.a.state).toBe("ran");
    expect(found.stages.b.state).toBe("off");
    expect(found.bundles.map((b) => b.head.ref)).toEqual(["rule/acme-0001@1"]);

    const none = CompactSearchResponse.parse(structured(await call(client, "search_rules", { scopes: ["acme"], text: "Haken", include_proposals: false })));
    expect(none.bundles).toEqual([]);
    expect(none.stages.c.state).toBe("off");

    expect(logRows(f)).toEqual([
      { channel: "mcp", operation: "propose", outcome: 201 },
      { channel: "mcp", operation: "list_proposals", outcome: 200 },
      { channel: "mcp", operation: "search", outcome: 200 },
      { channel: "mcp", operation: "search", outcome: 200 },
    ]);
  });

  it("reads a rule and its provenance by ref", async () => {
    const f = await access();
    storeSources(f);
    const client = await connect(f, await person(f));
    await call(client, "propose_rule", proposalBody());

    const rule = structured(await call(client, "read_rule", { ref: "rule/acme-0001" }));
    expect(rule).toMatchObject({ bundle: { head: { ref: "rule/acme-0001@1" } }, decisions: [] });
    const origin = structured(await call(client, "provenance", { ref: "rule/acme-0001@1" }));
    expect(origin).toMatchObject({ ref: "rule/acme-0001@1" });
    expectToolError(await call(client, "read_rule", { ref: "rule/acme-0099" }), "not-found");
  });

  it("answers scope-not-allowed alike for a foreign and a missing scope", async () => {
    const f = await access();
    const client = await connect(f, await person(f));
    for (const scope of ["beta", "nowhere"]) {
      expectToolError(await call(client, "search_rules", { scopes: [scope], text: "Haken" }), "scope-not-allowed");
      expectToolError(await call(client, "open_proposals", { scope }), "scope-not-allowed");
      expectToolError(await call(client, "read_rule", { ref: `rule/${scope}-0001` }), "scope-not-allowed");
      expectToolError(await call(client, "propose_rule", proposalBody({ scope })), "scope-not-allowed");
    }
    expectToolError(
      await call(client, "search_rules", { scopes: ["acme", "beta"], text: "Haken", cross_scope: true }),
      "scope-not-allowed",
    );
  });

  it("lists only the grant's scopes", async () => {
    const f = await access();
    const client = await connect(f, await person(f));
    expect(structured(await call(client, "scopes"))).toEqual({
      scopes: [{ scope: "acme", locked: false, confirmed: 0, proposed: 0, stages: { a: "on", b: "off", c: "off" } }],
    });
  });

  it("maps a missing right, a missing flag and a refused quote to the HTTP codes", async () => {
    const f = await access();
    storeSources(f);
    const client = await connect(f, await person(f, ["acme", "beta"], ["read"]));
    expectToolError(await call(client, "propose_rule", proposalBody()), "channel-not-allowed");
    expectToolError(
      await call(client, "search_rules", { scopes: ["acme", "beta"], text: "Haken" }),
      "multiple-scopes-without-flag",
    );
    expect(f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM rule").get()).toEqual({ n: 0 });
  });

  it("refuses a quote that is not in the source", async () => {
    const f = await access();
    storeSources(f);
    const client = await connect(f, await person(f));
    const source = { kind: "jamie", id: "jamie:m-42", quote: "this sentence was never said in the meeting", timestamp_s: 120, link: "https://jamie.example/m-42" };
    const refused = await call(client, "propose_rule", proposalBody({ source }));
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({ error: "quote-not-found", diagnosis: { cause: "no-match" } });
    expect(logRows(f)).toEqual([{ channel: "mcp", operation: "propose", outcome: 422 }]);
  });

  it("rejects input that does not match the tool schema", async () => {
    const f = await access();
    const client = await connect(f, await person(f));
    const result = await call(client, "search_rules", { scopes: ["acme"] });
    expect(result.isError).toBe(true);
  });

  it("names a missing field of details and shows an example, so the agent can correct itself (Q18)", async () => {
    const f = await access();
    storeSources(f);
    const client = await connect(f, await person(f));
    const result = await call(client, "propose_rule", proposalBody({ kind: "commitment", details: { debtor: "entity/acme-e0001", creditor: null, due_basis: "stated" } }));
    expect(result.isError).toBe(true);
    const [content] = result.content;
    const text = content?.type === "text" ? content.text : "";
    expect(text).toContain('due is missing; due is "YYYY-MM-DD" or "none"');
    expect(text).toContain('Example: {"debtor":"entity/acme-e0001"');
  });
});

describe("MCP endpoint", () => {
  it("answers 401 with the challenge before the transport", async () => {
    const f = await access();
    f.person("anna@example.org");
    const approvalJwt = await f.sign({ email: "anna@example.org" }, { aud: AUD.approval });
    for (const headers of [{}, { "cf-access-jwt-assertion": approvalJwt }]) {
      const response = await postRaw(f, headers);
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe(CHALLENGE);
      expect(await body(response)).toEqual({ error: "unauthorized", remedy: UNAUTHORIZED_REMEDY });
    }
  });

  it("answers 401 for a service token whose common name has only a service grant (D433, until then 403)", async () => {
    const f = await access();
    f.service("svc.access");
    const jwt = await f.sign({ common_name: "svc.access" }, { aud: AUD.mcp });
    const response = await postRaw(f, { "cf-access-jwt-assertion": jwt });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(CHALLENGE);
  });

  it("answers GET and DELETE with 405", async () => {
    const f = await access();
    const headers = await person(f);
    for (const method of ["GET", "DELETE"]) {
      const response = await f.app.request("/mcp", { method, headers });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
      expect(await body(response)).toEqual({ error: "method-not-allowed" });
    }
  });

  it("refuses a foreign browser origin and accepts its own", async () => {
    const f = await access();
    const headers = await person(f);
    const foreign = await postRaw(f, { ...headers, origin: "https://evil.example" });
    expect(foreign.status).toBe(403);
    expect(await body(foreign)).toEqual({ error: "csrf-failed" });
    const own = await postRaw(f, { ...headers, origin: PUBLIC_URL });
    expect(own.status).toBe(200);
    expect(await body(own)).toMatchObject({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "groundnote" } } });
  });
});
