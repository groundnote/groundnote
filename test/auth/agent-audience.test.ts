import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import { StartupError } from "../../src/config/errors.js";
import { parseConfig } from "../../src/config/file.js";
import { validConfig } from "../support/config.js";
import { accessApp, AUD, body, type AppFixture } from "../http/fixture.js";

/** A second Access application in front of `/mcp`, reserved for agents (architecture.md §5.1). */
const AGENT_AUD = "aud-mcp-agent";
const AGENT = "memory-agent@example.org";
const PERSON = "anna@example.org";

const access = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...(validConfig().access as Record<string, unknown>),
  ...overrides,
});
const withAgent = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
  access({ aud_mcp_agent: AGENT_AUD, agent_emails: [AGENT], ...overrides });

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

async function app(accessConfig: Record<string, unknown> = withAgent()): Promise<AppFixture> {
  const f = await accessApp(["acme", "beta"], { config: { access: accessConfig } });
  fixtures.push(f);
  return f;
}

const get = (f: AppFixture, path: string, jwt: string): Promise<Response> =>
  Promise.resolve(f.app.request(path, { headers: { "cf-access-jwt-assertion": jwt } }));

/** An authenticated `GET /mcp` reaches the MCP route, which serves POST only → 405. */
async function expectMcpReached(response: Response): Promise<void> {
  expect(response.status).toBe(405);
  expect(await body(response)).toEqual({ error: "method-not-allowed" });
}

async function expectUnauthorized(response: Response): Promise<void> {
  expect(response.status).toBe(401);
  expect((await body(response)).error).toBe("unauthorized");
}

/** A person with every right a person grant can hold, in every scope. */
const fullPerson = (f: AppFixture) => f.person(PERSON, ["acme", "beta"], ["read", "propose", "decide", "redact"]);

describe("agent audience on the MCP channel", () => {
  it("never lets a person with a full grant in through the agent AUD", async () => {
    const f = await app();
    fullPerson(f);
    f.person(AGENT);
    await expectUnauthorized(await get(f, "/mcp", await f.sign({ email: PERSON }, { aud: AGENT_AUD })));
    await expectUnauthorized(await get(f, "/mcp", await f.sign({ email: "Anna@Example.org" }, { aud: AGENT_AUD })));
    expect(f.logs.join("")).not.toContain(PERSON);
  });

  it("binds a token that carries both MCP audiences to the agent list", async () => {
    const f = await app();
    fullPerson(f);
    await expectUnauthorized(await get(f, "/mcp", await f.sign({ email: PERSON }, { aud: [AUD.mcp, AGENT_AUD] })));
  });

  it("accepts a listed agent with its own grant, in any ASCII case", async () => {
    const f = await app();
    f.person(AGENT);
    await expectMcpReached(await get(f, "/mcp", await f.sign({ email: AGENT }, { aud: AGENT_AUD })));
    await expectMcpReached(await get(f, "/mcp", await f.sign({ email: "Memory-Agent@Example.ORG" }, { aud: AGENT_AUD })));
  });

  it("still needs an active grant for a listed agent", async () => {
    const f = await app();
    fullPerson(f);
    await expectUnauthorized(await get(f, "/mcp", await f.sign({ email: AGENT }, { aud: AGENT_AUD })));
  });

  it("refuses an Access service token with the agent AUD", async () => {
    const f = await app();
    f.service(AGENT);
    await expectUnauthorized(await get(f, "/mcp", await f.sign({ common_name: AGENT }, { aud: AGENT_AUD })));
  });

  it.each([
    ["/v1/anything"],
    ["/v1/rules/acme-0001/decision"],
    ["/approval"],
  ])("does not open %s for the agent AUD", async (path) => {
    const f = await app();
    f.person(AGENT, ["acme"], ["read", "propose", "decide"]);
    const response = await get(f, path, await f.sign({ email: AGENT }, { aud: AGENT_AUD }));
    expect(response.status).toBe(401);
  });

  it("leaves aud_mcp as it was, for persons and for the agent", async () => {
    const f = await app();
    fullPerson(f);
    f.person(AGENT);
    await expectMcpReached(await get(f, "/mcp", await f.sign({ email: PERSON }, { aud: AUD.mcp })));
    await expectMcpReached(await get(f, "/mcp", await f.sign({ email: AGENT }, { aud: AUD.mcp })));
    await expectUnauthorized(await get(f, "/mcp", await f.sign({ email: "bob@example.org" }, { aud: AUD.mcp })));
  });

  it("accepts a token with both MCP audiences for a listed agent only", async () => {
    const f = await app();
    fullPerson(f);
    f.person(AGENT);
    await expectMcpReached(await get(f, "/mcp", await f.sign({ email: AGENT }, { aud: [AUD.mcp, AGENT_AUD] })));
    await expectUnauthorized(await get(f, "/mcp", await f.sign({ email: PERSON }, { aud: [AGENT_AUD, AUD.mcp] })));
  });

  it.each([
    ["a non-ASCII e-mail", { email: "agënt@example.org" }],
    ["neither email nor common_name", { sub: "x" }],
  ])("answers 401 for the agent AUD with %s", async (_label, claims) => {
    const f = await app();
    f.person(AGENT);
    f.person("agënt@example.org");
    await expectUnauthorized(await get(f, "/mcp", await f.sign(claims, { aud: AGENT_AUD })));
    await expectUnauthorized(await get(f, "/mcp", await f.sign(claims, { aud: [AUD.mcp, AGENT_AUD] })));
  });

  it("refuses the agent AUD when no agent application is configured", async () => {
    const f = await app(access());
    f.person(AGENT);
    await expectUnauthorized(await get(f, "/mcp", await f.sign({ email: AGENT }, { aud: AGENT_AUD })));
    await expectMcpReached(await get(f, "/mcp", await f.sign({ email: AGENT }, { aud: AUD.mcp })));
  });
});

/** `GET` with the path byte for byte: `app.request` builds a `Request`, whose URL parser removes dot segments itself. */
function rawGet(port: number, path: string, jwt: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET", headers: { "cf-access-jwt-assertion": jwt } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

describe("agent AUD behind dot segments over the node listener", () => {
  it("never reaches approval or api through /mcp/..", async () => {
    const f = await app();
    f.person(AGENT, ["acme"], ["read", "propose", "decide"]);
    const jwt = await f.sign({ email: AGENT }, { aud: AGENT_AUD });
    const server = serve({ fetch: f.app.fetch, port: 0, hostname: "127.0.0.1" });
    try {
      await new Promise((listening) => server.once("listening", listening));
      const port = (server.address() as AddressInfo).port;
      for (const path of ["/mcp/%2e%2e/approval", "/mcp/../approval", "/mcp/%2E%2E/v1/rules/acme-0001/decision"]) {
        expect(await rawGet(port, path, jwt), path).toBe(401);
      }
      expect([401, 404]).toContain(await rawGet(port, "/mcp/..%2fapproval", jwt));
      expect(await rawGet(port, "/mcp", jwt)).toBe(405);
    } finally {
      await new Promise((closed) => server.close(closed));
    }
  });
});

describe("agent identities on the approval channel", () => {
  it("refuses a listed agent with 403 even with its own grant and the approval AUD", async () => {
    const f = await app();
    fullPerson(f);
    f.person(AGENT, ["acme"], ["read", "propose", "decide"]);
    for (const aud of [AUD.approval, [AUD.approval, AGENT_AUD]]) {
      const response = await get(f, "/approval", await f.sign({ email: AGENT }, { aud }));
      expect(response.status).toBe(403);
    }
    expect((await get(f, "/v1/rules/acme-0001/decision", await f.sign({ email: AGENT }, { aud: AUD.approval }))).status).toBe(403);
    expect((await get(f, "/approval", await f.sign({ email: PERSON }, { aud: AUD.approval }))).status).toBe(200);
  });

  it("lets the same address decide when it is not listed", async () => {
    const f = await app(access());
    f.person(AGENT, ["acme"], ["read", "propose", "decide"]);
    expect((await get(f, "/approval", await f.sign({ email: AGENT }, { aud: AUD.approval }))).status).toBe(200);
  });
});

describe("access.aud_mcp_agent and access.agent_emails", () => {
  function refusal(accessConfig: Record<string, unknown>): string {
    try {
      parseConfig({ ...validConfig(), access: accessConfig });
    } catch (error) {
      if (error instanceof StartupError) return error.reason;
      throw error;
    }
    throw new Error("expected parseConfig to refuse");
  }

  it("accepts both fields together and neither", () => {
    expect(parseConfig({ ...validConfig(), access: withAgent() }).access).toMatchObject({ aud_mcp_agent: AGENT_AUD, agent_emails: [AGENT] });
    expect(parseConfig({ ...validConfig(), access: access() }).access?.aud_mcp_agent).toBeUndefined();
  });

  it.each([
    ["the AUD without e-mails", access({ aud_mcp_agent: AGENT_AUD })],
    ["e-mails without the AUD", access({ agent_emails: [AGENT] })],
    ["an empty e-mail list", withAgent({ agent_emails: [] })],
    ["an uppercase e-mail", withAgent({ agent_emails: ["Memory-Agent@example.org"] })],
    ["a non-ASCII e-mail", withAgent({ agent_emails: ["agënt@example.org"] })],
    ["no e-mail", withAgent({ agent_emails: ["memory-agent"] })],
    ["a duplicate e-mail", withAgent({ agent_emails: [AGENT, AGENT] })],
    ["an empty AUD", withAgent({ aud_mcp_agent: "" })],
    ["the AUD of aud_mcp", withAgent({ aud_mcp_agent: AUD.mcp })],
    ["the AUD of aud_approval", withAgent({ aud_mcp_agent: AUD.approval })],
    ["the AUD of aud_api", withAgent({ aud_mcp_agent: AUD.api })],
  ])("rejects %s", (_name, accessConfig) => {
    expect(refusal(accessConfig)).toBe("config-invalid");
  });
});
