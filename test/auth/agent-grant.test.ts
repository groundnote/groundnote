import { EventEmitter } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { credentialKind, type Channel, type Credential } from "../../src/auth/identity.js";
import {
  AccessError,
  AGENT_OPERATIONS,
  authorizeScopes,
  grantExpired,
  identifyCaller,
  OPERATION_RIGHT,
  type Operation,
} from "../../src/auth/scope-check.js";
import { parseEnv } from "../../src/config/env.js";
import { StartupError } from "../../src/config/errors.js";
import { bearerIdentity, type Grant } from "../../src/db/ops-store.js";
import { OpenAnswers } from "../../src/http/open-answers.js";
import { jsonLogger } from "../../src/log.js";
import { newAgentToken, newServiceToken } from "../../src/ops/app.js";
import { validConfig } from "../support/config.js";
import { NOW } from "../support/db.js";
import { accessApp, AUD, CHALLENGE, devApp, devEnv, PUBLIC_URL, type AppFixture, type FixtureOptions } from "../http/fixture.js";

/** The agent application of D431 in front of `/mcp`. */
const AGENT_AUD = "aud-mcp-agent";
const DAY_MS = 86_400_000;
const DAY_S = 86_400;

const fixtures: AppFixture[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const f of fixtures.splice(0)) f.close();
});

const withAgentApplication = { ...(validConfig().access as Record<string, unknown>), aud_mcp_agent: AGENT_AUD, agent_emails: ["memory-agent@example.org"] };

async function access(options: FixtureOptions = {}): Promise<AppFixture> {
  const f = await accessApp(["acme", "beta"], { ...options, config: { access: withAgentApplication, ...options.config } });
  fixtures.push(f);
  return f;
}

function dev(options: FixtureOptions = {}): AppFixture {
  const f = devApp(devEnv(), ["acme", "beta"], options);
  fixtures.push(f);
  return f;
}

/** An agent grant behind Access, for the common name of a Cloudflare service token. */
const accessAgent = (f: AppFixture, commonName: string, scopes = ["acme"], expiresInDays = 30): Grant =>
  f.stores.ops.createGrant({ kind: "agent", auth: "access-agent", identity: commonName, scopes, rights: ["read"], label: null, expiresInDays });

/** An agent grant without Access and its `gna_` token. */
function bearerAgent(f: AppFixture, scopes = ["acme"], expiresInDays = 30): { grant: Grant; token: string } {
  const token = newAgentToken();
  const grant = f.stores.ops.createGrant({ kind: "agent", auth: "agent-bearer", identity: bearerIdentity(token), scopes, rights: ["read"], label: null, expiresInDays });
  return { grant, token };
}

const jwtHeader = async (f: AppFixture, claims: Record<string, unknown>, aud: string | string[] = AUD.mcp, atS = 0): Promise<Record<string, string>> => ({
  "cf-access-jwt-assertion": await f.sign(claims, { aud, issuedAtInS: atS, expiresInS: atS + 300 }),
});
const bearerHeader = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

/** An authenticated `GET /mcp` reaches the MCP route, which serves POST only → 405. */
async function status(f: AppFixture, headers: Record<string, string>, path = "/mcp"): Promise<number> {
  return (await f.app.request(path, { headers })).status;
}

async function expectUnauthorized(f: AppFixture, headers: Record<string, string>, path = "/mcp"): Promise<void> {
  const response = await f.app.request(path, { headers });
  expect(response.status, path).toBe(401);
  if (path === "/mcp" || path.startsWith("/v1/")) expect(response.headers.get("www-authenticate")).toBe(CHALLENGE);
}

async function connect(f: AppFixture, headers: Record<string, string>): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/mcp`), { fetch: async (url, init) => f.app.request(url, init), requestInit: { headers } });
  const client = new Client({ name: "agent-grant-test", version: "0.0.0" });
  await client.connect(transport);
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  return CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
}

const toolError = (result: CallToolResult): unknown => (result.isError === true ? result.structuredContent : undefined);

const logRows = (f: AppFixture, scope: string): unknown[] =>
  f.stores.scopes.open(scope).prepare("SELECT grant_id, channel, operation FROM search_log ORDER BY at").all();

describe("agent credentials on mcp behind Access (D433)", () => {
  it("reads a service token's JWT on mcp as an agent, from aud_mcp and from the agent application", async () => {
    const f = await access();
    accessAgent(f, "ci-reader");
    for (const aud of [AUD.mcp, AGENT_AUD, [AUD.mcp, AGENT_AUD]]) {
      expect(await status(f, await jwtHeader(f, { common_name: "ci-reader" }, aud))).toBe(405);
    }
  });

  it("answers 401 for a service token with only a service grant, on both audiences (until now 403)", async () => {
    const f = await access();
    f.service("svc-token", ["acme"], ["read", "propose"]);
    for (const aud of [AUD.mcp, AGENT_AUD]) await expectUnauthorized(f, await jwtHeader(f, { common_name: "svc-token" }, aud));
    expect(await status(f, await jwtHeader(f, { common_name: "svc-token" }, AUD.api), "/v1/status")).toBe(200);
  });

  it("lets an agent with the common name of a service grant reach only its agent grant", async () => {
    const f = await access();
    f.service("shared-cn", ["acme"], ["read", "propose"]);
    const agent = accessAgent(f, "shared-cn", ["beta"]);
    const client = await connect(f, await jwtHeader(f, { common_name: "shared-cn" }));
    expect((await call(client, "scopes")).isError).not.toBe(true);
    expect(toolError(await call(client, "search_rules", { scopes: ["acme"], text: "Lieferzeit" }))).toEqual({ error: "scope-not-allowed" });
    expect(logRows(f, "beta")).toEqual([{ grant_id: agent.id, channel: "mcp", operation: "list_scopes" }]);
    expect(logRows(f, "acme")).toEqual([]);
  });

  it("never reaches a person grant whose e-mail is the agent's common name", async () => {
    const f = await access();
    f.person("anna@example.org", ["acme"], ["read", "propose"]);
    await expectUnauthorized(f, await jwtHeader(f, { common_name: "anna@example.org" }));
    expect(await status(f, await jwtHeader(f, { email: "anna@example.org" }))).toBe(405);
  });

  it("answers 401 for an unknown or disabled common name; disable takes effect on the next request", async () => {
    const f = await access();
    const agent = accessAgent(f, "ci-reader");
    const headers = await jwtHeader(f, { common_name: "ci-reader" });
    await expectUnauthorized(f, await jwtHeader(f, { common_name: "nobody" }));
    expect(await status(f, headers)).toBe(405);
    f.stores.ops.disableGrant(agent.id);
    await expectUnauthorized(f, headers);
  });

  it("answers 401 at the exact instant of expiry and logs grant-expired", async () => {
    let at = new Date(NOW.getTime() + DAY_MS - 1);
    const f = await access({ now: () => at });
    const agent = accessAgent(f, "ci-reader", ["acme"], 1);
    expect(await status(f, await jwtHeader(f, { common_name: "ci-reader" }, AUD.mcp, DAY_S - 1))).toBe(405);
    at = new Date(NOW.getTime() + DAY_MS);
    await expectUnauthorized(f, await jwtHeader(f, { common_name: "ci-reader" }, AUD.mcp, DAY_S));
    const denied = f.logs.map((line) => JSON.parse(line) as Record<string, unknown>).filter((l) => l.event === "access-denied");
    expect(denied.at(-1)).toMatchObject({ grant: agent.id, channel: "mcp", code: "unauthorized", reason: "grant-expired" });
  });

  it("never reads a gna_ bearer, also with an agent-bearer grant left from a dev-token run", async () => {
    const f = await access();
    const { token } = bearerAgent(f);
    await expectUnauthorized(f, bearerHeader(token));
    await expectUnauthorized(f, bearerHeader(token), "/v1/status");
    await expectUnauthorized(f, bearerHeader(token), "/approval");
  });

  it("answers 401 for a JWT and a bearer on one request", async () => {
    const f = await access();
    accessAgent(f, "ci-reader");
    const { token } = bearerAgent(f);
    await expectUnauthorized(f, { ...(await jwtHeader(f, { common_name: "ci-reader" })), ...bearerHeader(token) });
  });

  it("keeps agent credentials off approval and api: there a common name is a service", async () => {
    const f = await access();
    accessAgent(f, "ci-reader");
    await expectUnauthorized(f, await jwtHeader(f, { common_name: "ci-reader" }, AUD.api), "/v1/status");
    await expectUnauthorized(f, await jwtHeader(f, { common_name: "ci-reader" }, AUD.approval), "/approval");
  });
});

describe("agent credentials on mcp without Access (D433)", () => {
  it("reads a gna_ bearer as an agent next to the dev MCP token", async () => {
    const f = dev();
    f.person("dev@example.org");
    const { token } = bearerAgent(f);
    expect(await status(f, bearerHeader(token))).toBe(405);
    expect(await status(f, bearerHeader(f.env.GROUNDNOTE_DEV_MCP_TOKEN ?? ""))).toBe(405);
  });

  it("answers 401 for an unknown, a disabled and an expired agent bearer", async () => {
    let at = NOW;
    const f = dev({ now: () => at });
    await expectUnauthorized(f, bearerHeader(newAgentToken()));
    const disabled = bearerAgent(f);
    f.stores.ops.disableGrant(disabled.grant.id);
    await expectUnauthorized(f, bearerHeader(disabled.token));
    const expiring = bearerAgent(f, ["acme"], 2);
    at = new Date(NOW.getTime() + 2 * DAY_MS - 1);
    expect(await status(f, bearerHeader(expiring.token))).toBe(405);
    at = new Date(NOW.getTime() + 2 * DAY_MS);
    await expectUnauthorized(f, bearerHeader(expiring.token));
    expect(f.logs.at(-1)).toContain('"reason":"grant-expired"');
  });

  it("answers 401 for a gna_ bearer on api and approval, a gn_ bearer on mcp, and a JWT with a bearer", async () => {
    const f = dev();
    const { token } = bearerAgent(f);
    const service = newServiceToken();
    f.stores.ops.createGrant({ kind: "service", auth: "bearer", identity: bearerIdentity(service), scopes: ["acme"], rights: ["read"], label: null });
    await expectUnauthorized(f, bearerHeader(token), "/v1/status");
    await expectUnauthorized(f, bearerHeader(token), "/approval");
    await expectUnauthorized(f, bearerHeader(service));
    expect(await status(f, bearerHeader(service), "/v1/status")).toBe(200);
    await expectUnauthorized(f, { ...bearerHeader(token), "cf-access-jwt-assertion": "x.y.z" });
  });
});

describe("what an agent may do on mcp (§5.2 step 4, §5.4)", () => {
  it("refuses an operation outside AGENT_OPERATIONS that its right would allow, with 403", async () => {
    const f = await access();
    accessAgent(f, "ci-reader", ["beta"]);
    f.person("anna@example.org", ["beta"], ["read"]);
    const agent = await connect(f, await jwtHeader(f, { common_name: "ci-reader" }));
    expect(toolError(await call(agent, "entity_knowledge", { id: "beta-e0001" }))).toEqual({ error: "channel-not-allowed" });
    const person = await connect(f, await jwtHeader(f, { email: "anna@example.org" }));
    expect(toolError(await call(person, "entity_knowledge", { id: "beta-e0001" }))).not.toEqual({ error: "channel-not-allowed" });
  });

  it("counts the request rate per agent grant", async () => {
    const f = await access({ config: { limits: { grant_requests_per_minute: 1 } } });
    accessAgent(f, "agent-a");
    accessAgent(f, "agent-b");
    const post = async (cn: string): Promise<number> =>
      (
        await f.app.request("/mcp", {
          method: "POST",
          headers: { ...(await jwtHeader(f, { common_name: cn })), "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }),
        })
      ).status;
    expect(await post("agent-a")).toBe(200);
    expect(await post("agent-a")).toBe(429);
    expect(await post("agent-b")).toBe(200);
  });

  it("counts the open answers of D432 per agent grant", async () => {
    const f = await access({ openAnswers: new OpenAnswers(1, Number.POSITIVE_INFINITY, 10) });
    accessAgent(f, "agent-a");
    accessAgent(f, "agent-b");
    const unsent = (): EventEmitter => Object.assign(new EventEmitter(), { closed: false, destroyed: false, writableFinished: false });
    const post = async (cn: string): Promise<number> =>
      (
        await f.app.request(
          "/mcp",
          {
            method: "POST",
            headers: { ...(await jwtHeader(f, { common_name: cn })), "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
          },
          { outgoing: unsent() },
        )
      ).status;
    expect(await post("agent-a")).toBe(200);
    expect(await post("agent-a")).toBe(429);
    expect(await post("agent-b")).toBe(200);
  });
});

/** One JSON-RPC message as a raw `POST /mcp`, without the handshake (the transport is stateless). */
const rpc = async (f: AppFixture, headers: Record<string, string>, method: string, params: Record<string, unknown> = {}): Promise<Response> =>
  f.app.request("/mcp", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

describe("edge cases of the agent credential (D433 with D431)", () => {
  const both = { email: "anna@example.org", common_name: "ci-reader" };

  it("reads a JWT with email and common_name on mcp as the person, never as the agent, without the agent application", async () => {
    const f = await accessApp(["acme", "beta"]);
    fixtures.push(f);
    accessAgent(f, "ci-reader");
    await expectUnauthorized(f, await jwtHeader(f, both));
    const person = f.person("anna@example.org", ["acme"], ["read"]);
    expect((await rpc(f, await jwtHeader(f, both), "tools/call", { name: "scopes", arguments: {} })).status).toBe(200);
    expect(logRows(f, "acme")).toEqual([{ grant_id: person.id, channel: "mcp", operation: "list_scopes" }]);
  });

  it("on the agent application admits a JWT with email and common_name only as a listed e-mail, never as the agent", async () => {
    const f = await access();
    accessAgent(f, "ci-reader");
    f.person("anna@example.org", ["acme"], ["read"]);
    for (const aud of [AGENT_AUD, [AUD.mcp, AGENT_AUD]]) await expectUnauthorized(f, await jwtHeader(f, both, aud));
    const listed = f.person("memory-agent@example.org", ["beta"], ["read"]);
    const headers = await jwtHeader(f, { email: "memory-agent@example.org", common_name: "ci-reader" }, AGENT_AUD);
    expect((await rpc(f, headers, "tools/call", { name: "scopes", arguments: {} })).status).toBe(200);
    expect(logRows(f, "beta")).toEqual([{ grant_id: listed.id, channel: "mcp", operation: "list_scopes" }]);
    expect(logRows(f, "acme")).toEqual([]);
  });

  it("answers 401 for an agent credential on the sealed routes, in both modes", async () => {
    const d = dev();
    const { token } = bearerAgent(d, ["acme"]);
    const a = await access();
    accessAgent(a, "ci-reader");
    const left = bearerAgent(a);
    const cases: [AppFixture, Record<string, string>][] = [
      [d, bearerHeader(token)],
      [a, bearerHeader(left.token)],
      [a, await jwtHeader(a, { common_name: "ci-reader" }, AUD.api)],
    ];
    for (const [f, headers] of cases) {
      const posted = await f.app.request("/v1/sealed", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}" });
      expect(posted.status).toBe(401);
      expect(posted.headers.get("www-authenticate")).toBe(CHALLENGE);
      await expectUnauthorized(f, headers, "/v1/sealed/acme/next?kind=value");
    }
  });

  it("refuses a disabled agent bearer on the next call of an open MCP session", async () => {
    const f = dev();
    const { grant, token } = bearerAgent(f);
    const client = await connect(f, bearerHeader(token));
    expect((await call(client, "scopes")).isError).not.toBe(true);
    f.stores.ops.disableGrant(grant.id);
    await expect(call(client, "scopes")).rejects.toThrow(/"error":"unauthorized"/);
    expect(logRows(f, "acme")).toEqual([{ grant_id: grant.id, channel: "mcp", operation: "list_scopes" }]);
  });

  it("refuses an expired agent on the next call of an open MCP session, at the exact instant", async () => {
    let at = new Date(NOW.getTime() + DAY_MS - 1);
    const f = await access({ now: () => at });
    accessAgent(f, "ci-reader", ["acme"], 1);
    const client = await connect(f, await jwtHeader(f, { common_name: "ci-reader" }, AUD.mcp, DAY_S - 1));
    expect((await call(client, "scopes")).isError).not.toBe(true);
    at = new Date(NOW.getTime() + DAY_MS);
    await expect(call(client, "scopes")).rejects.toThrow(/"error":"unauthorized"/);
  });

  it("counts the request rate per grant, not per identity string, and answers 429 with Retry-After", async () => {
    const f = await access({ config: { limits: { grant_requests_per_minute: 1 } } });
    f.person("anna@example.org", ["acme"], ["read"]);
    const first = accessAgent(f, "anna@example.org");
    const asPerson = await jwtHeader(f, { email: "anna@example.org" });
    const asAgent = await jwtHeader(f, { common_name: "anna@example.org" });
    const scopes = { name: "scopes", arguments: {} };
    expect((await rpc(f, asPerson, "tools/call", scopes)).status).toBe(200);
    const limited = await rpc(f, asPerson, "tools/call", scopes);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await rpc(f, asAgent, "tools/call", scopes)).status).toBe(200);
    expect((await rpc(f, asAgent, "tools/call", scopes)).status).toBe(429);
    f.stores.ops.disableGrant(first.id);
    accessAgent(f, "anna@example.org");
    expect((await rpc(f, asAgent, "tools/call", scopes)).status).toBe(200);
  });

  it("runs no operation for an agent through prompts and serves no resources", async () => {
    const f = await access();
    accessAgent(f, "ci-reader");
    const headers = await jwtHeader(f, { common_name: "ci-reader" });
    const client = await connect(f, headers);
    const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
    for (const name of prompts) {
      const args = { scope: "beta", name: "Sales North", type: "department", entity: "Sales North", new_parent: "top", message: "Wann kommt die Lieferung?", source: "mail:<invented@example.org>", ref: "source/mail:<invented@example.org>", description: "Angebot", request: "Mails zum Angebot" };
      expect((await client.getPrompt({ name, arguments: args })).messages.length, name).toBeGreaterThan(0);
    }
    expect(prompts.length).toBe(7);
    for (const scope of ["acme", "beta"]) expect(logRows(f, scope)).toEqual([]);
    const resources = (await (await rpc(f, headers, "resources/list")).json()) as { error?: { code: number } };
    expect(resources.error?.code).toBe(-32601);
    const denied = f.logs.map((line) => JSON.parse(line) as Record<string, unknown>).filter((l) => l.event === "access-denied");
    expect(denied).toEqual([]);
  });
});

describe("scope check for agent grants (unit)", () => {
  const log = jsonLogger(() => undefined, () => NOW);
  const grant = (overrides: Partial<Grant> = {}): Grant => ({
    id: "agent:1",
    kind: "agent",
    auth: "access-agent",
    identity: "ci-reader",
    scopes: ["acme"],
    rights: ["read"],
    label: null,
    active: true,
    createdAt: NOW.toISOString(),
    disabledAt: null,
    expiresAt: new Date(NOW.getTime() + DAY_MS).toISOString(),
    ...overrides,
  });

  it("answers agent for both agent auth kinds and never service", () => {
    const kinds = (["access-agent", "agent-bearer", "access-service", "bearer", "email"] as const).map((auth) => credentialKind({ auth, identity: "x" }));
    expect(kinds).toEqual(["agent", "agent", "service", "service", "person"]);
  });

  it("treats an expires_at at or before now, unreadable or missing as expired", () => {
    expect(grantExpired(grant(), NOW)).toBe(false);
    expect(grantExpired(grant({ expiresAt: NOW.toISOString() }), NOW)).toBe(true);
    for (const expiresAt of ["not-a-date", "", null]) expect(grantExpired(grant({ expiresAt }), NOW), String(expiresAt)).toBe(true);
    expect(grantExpired(grant({ kind: "person", auth: "email", expiresAt: null }), NOW)).toBe(false);
  });

  it("opens exactly the listed operations to an agent, and only on mcp", () => {
    const caller = { channel: "mcp" as Channel, grant: grant(), credential: { auth: "access-agent", identity: "ci-reader" } as Credential };
    const opened = (Object.keys(OPERATION_RIGHT) as Operation[]).filter((operation) => {
      try {
        authorizeScopes(caller, { operation, scopes: ["acme"], crossScope: false }, log);
        return true;
      } catch (error) {
        if (error instanceof AccessError && error.code === "channel-not-allowed") return false;
        throw error;
      }
    });
    expect(new Set(opened)).toEqual(AGENT_OPERATIONS);
    expect(AGENT_OPERATIONS.has("read_knowledge")).toBe(false);
  });

  it("refuses an agent credential on approval and api with 403 behind the readers", () => {
    const f = dev();
    accessAgent(f, "ci-reader");
    const deps = { ops: f.stores.ops, log, agentApplicationEmails: new Set<string>(), now: () => NOW };
    const credential: Credential = { auth: "access-agent", identity: "ci-reader" };
    expect(identifyCaller(credential, "mcp", deps).grant.kind).toBe("agent");
    for (const channel of ["approval", "api"] as const) {
      expect(() => identifyCaller(credential, channel, deps)).toThrow(expect.objectContaining({ status: 403, code: "channel-not-allowed" }));
    }
  });
});

describe("GROUNDNOTE_DEV_MCP_TOKEN in bearer format", () => {
  it.each([
    ["gn_", newServiceToken()],
    ["gna_", newAgentToken()],
  ])("refuses to start with a %s token as dev-token-format", (_label, token) => {
    let reason: string | undefined;
    try {
      parseEnv({ ...devEnv(), GROUNDNOTE_DEV_MCP_TOKEN: token });
    } catch (error) {
      if (!(error instanceof StartupError)) throw error;
      reason = error.reason;
    }
    expect(reason).toBe("dev-token-format");
  });

  it("starts with a dev token in neither format", () => {
    expect(parseEnv(devEnv()).authMode).toBe("dev-token");
  });
});
