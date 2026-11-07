import { afterEach, describe, expect, it, vi } from "vitest";
import { McpLimiter } from "../../src/http/mcp-limit.js";
import { RateLimiter } from "../../src/http/rate-limit.js";
import { mcpClient } from "../e2e/stack.js";
import { NOW } from "../support/db.js";
import { accessApp, AUD, body, type AppFixture } from "./fixture.js";
import { postProposal, proposalBody, serviceBearer, storeSources } from "./proposal-fixtures.js";

const message = (method: string): string => JSON.stringify({ jsonrpc: "2.0", id: 1, method });
const toolCall = (name: string, id = 1): Record<string, unknown> => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });
const CALL = message("tools/call");
const PROPOSE = JSON.stringify(toolCall("propose_rule"));
const SCOPES = JSON.stringify(toolCall("scopes"));

function limiter(grant = 100, probes = 100): { limit: { take(id: string, body: string): number }; full: McpLimiter; advance(ms: number): void } {
  let at = NOW.getTime();
  const now = (): Date => new Date(at);
  const full = new McpLimiter({ grant_requests_per_minute: grant }, new RateLimiter(probes, now), new RateLimiter(1000, now), now);
  return {
    limit: { take: (id, body) => full.take(id, body)?.retryAfter ?? 0 },
    full,
    advance: (ms) => (at += ms),
  };
}

describe("McpLimiter", () => {
  it("keeps the handshake and the list methods out of the call budget, up to twice its size", () => {
    const { limit } = limiter(4);
    const free = ["initialize", "notifications/initialized", "ping", "tools/list", "prompts/list", "resources/list", "resources/templates/list", "notifications/cancelled"];
    for (const method of free) expect(limit.take("g", message(method)), method).toBe(0);
    expect(limit.take("g", message("ping"))).toBe(8);
    for (let i = 0; i < 4; i++) expect(limit.take("g", CALL)).toBe(0);
    expect(limit.take("g", CALL)).toBeGreaterThan(0);
  });

  it("lets a free message through when the call budget is empty, and the free bucket refills", () => {
    const fixture = limiter(1);
    const { limit } = fixture;
    expect(limit.take("g", CALL)).toBe(0);
    expect(limit.take("g", CALL)).toBe(60);
    expect(limit.take("g", message("tools/list"))).toBe(0);
    expect(limit.take("g", message("tools/list"))).toBe(0);
    expect(limit.take("g", message("tools/list"))).toBe(30);
    fixture.advance(30_000);
    expect(limit.take("g", message("tools/list"))).toBe(0);
    expect(limit.take("other", message("tools/list"))).toBe(0);
  });

  it("charges a batch per message, free methods included", () => {
    const { limit } = limiter(3);
    const batch = (...methods: string[]) => JSON.stringify(methods.map((m) => JSON.parse(message(m)) as unknown));
    expect(limit.take("g", batch("tools/call", "tools/call", "tools/list"))).toBe(0);
    expect(limit.take("g", batch("tools/list", "tools/list"))).toBeGreaterThan(0);
    expect(limit.take("h", batch("ping"))).toBe(0);
    expect(limit.take("h", batch("ping"))).toBe(0);
    expect(limit.take("i", batch(...Array.from({ length: 4 }, () => "tools/call")))).toBeGreaterThan(0);
  });

  it("charges every entry of a batch, also one without a method", () => {
    const { limit } = limiter(3);
    const answer = { jsonrpc: "2.0", id: 9, result: {} };
    const body = JSON.stringify([...Array.from({ length: 3 }, () => JSON.parse(CALL) as unknown), answer]);
    expect(limit.take("g", body)).toBeGreaterThan(0);
    expect(limit.take("h", JSON.stringify(answer))).toBe(0);
    expect(limit.take("h", JSON.stringify(answer))).toBe(0);
    expect(limit.take("h", JSON.stringify(answer))).toBe(0);
    expect(limit.take("h", JSON.stringify(answer))).toBeGreaterThan(0);
  });

  it("counts an unparsable or empty body", () => {
    const { limit } = limiter(1);
    expect(limit.take("g", "not json")).toBe(0);
    expect(limit.take("g", "[]")).toBeGreaterThan(0);
  });

  it("limits per grant and says when the next token comes", () => {
    const fixture = limiter(2);
    const { limit } = fixture;
    expect(limit.take("g", CALL)).toBe(0);
    expect(limit.take("g", CALL)).toBe(0);
    expect(limit.take("g", CALL)).toBe(30);
    expect(limit.take("h", CALL)).toBe(0);
    fixture.advance(30_000);
    expect(limit.take("g", CALL)).toBe(0);
  });

  it("counts propose_rule against the proposal bucket, no other tool and no bare tools/call", () => {
    const { limit } = limiter(100, 2);
    for (const other of [SCOPES, CALL, message("tools/list"), JSON.stringify({ method: "tools/call", params: "propose_rule" })]) {
      for (let i = 0; i < 3; i++) expect(limit.take("g", other)).toBe(0);
    }
    expect(limit.take("g", PROPOSE)).toBe(0);
    expect(limit.take("g", PROPOSE)).toBe(0);
    expect(limit.take("g", PROPOSE)).toBe(30);
    expect(limit.take("g", SCOPES)).toBe(0);
    expect(limit.take("h", PROPOSE)).toBe(0);
  });

  it("counts every propose_rule of a batch", () => {
    const { limit } = limiter(100, 2);
    const batch = (...names: string[]) => JSON.stringify(names.map((name, i) => toolCall(name, i)));
    expect(limit.take("g", batch("scopes", "propose_rule", "propose_rule"))).toBe(0);
    expect(limit.take("g", batch("propose_rule"))).toBeGreaterThan(0);
    expect(limit.take("h", batch("propose_rule", "scopes", "propose_rule", "propose_rule"))).toBeGreaterThan(0);
  });
});

describe("McpLimiter over a batch", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const batchOf = (count: number, entry: unknown): string => JSON.stringify(Array.from({ length: count }, () => entry));
  const proposeBatch = (count: number): string => JSON.stringify(Array.from({ length: count }, (_, i) => toolCall("propose_rule", i)));

  it("refuses more entries than the SDK takes, for one token and without touching an entry", () => {
    const { full, limit } = limiter(100);
    expect(full.take("g", batchOf(100, JSON.parse(CALL)))).toBeNull();
    const fresh = limiter(100);
    expect(fresh.full.take("g", batchOf(101, JSON.parse(CALL)))).toMatchObject({ bucket: "batch-size" });
    for (let i = 0; i < 99; i++) expect(fresh.limit.take("g", CALL)).toBe(0);
    expect(fresh.limit.take("g", CALL)).toBeGreaterThan(0);
    expect(limit.take("g", CALL)).toBeGreaterThan(0);
  });

  it("stays cheap on the largest body of entries the route lets through", () => {
    const { full } = limiter(600);
    const body = `[${Array.from({ length: 131_000 }, () => "0").join(",")}]`;
    const started = performance.now();
    expect(full.take("g", body)).toMatchObject({ bucket: "batch-size" });
    expect(performance.now() - started).toBeLessThan(250);
  });

  it("takes the token of a batch before it parses: an empty bucket reads nothing", () => {
    const { limit } = limiter(1);
    expect(limit.take("g", CALL)).toBe(0);
    const parse = vi.spyOn(JSON, "parse");
    expect(limit.take("g", ` [${CALL}]`)).toBeGreaterThan(0);
    expect(parse).not.toHaveBeenCalled();
  });

  it("parses a single message only while a bucket can pay for it", () => {
    const { limit } = limiter(1);
    expect(limit.take("g", CALL)).toBe(0);
    expect(limit.take("g", message("ping"))).toBe(0);
    expect(limit.take("g", message("ping"))).toBe(0);
    expect(limit.take("g", message("ping"))).toBeGreaterThan(0);
    const parse = vi.spyOn(JSON, "parse");
    expect(limit.take("g", CALL)).toBeGreaterThan(0);
    expect(parse).not.toHaveBeenCalled();
  });

  it("charges an unparsable batch once", () => {
    const { limit } = limiter(2);
    expect(limit.take("g", "[not json")).toBe(0);
    expect(limit.take("g", CALL)).toBe(0);
    expect(limit.take("g", CALL)).toBeGreaterThan(0);
  });

  it("takes ten propose_rule in a POST and refuses the eleventh, whatever the buckets hold", () => {
    const { full, limit } = limiter(600, 600);
    expect(full.take("g", proposeBatch(10))).toBeNull();
    expect(full.take("h", proposeBatch(11))).toMatchObject({ bucket: "batch-proposals" });
    expect(limit.take("i", proposeBatch(11))).toBeGreaterThan(0);
  });

  it("a refused eleventh takes nothing from the proposal bucket", () => {
    const { limit } = limiter(600, 2);
    expect(limit.take("g", proposeBatch(11))).toBeGreaterThan(0);
    expect(limit.take("g", PROPOSE)).toBe(0);
    expect(limit.take("g", PROPOSE)).toBe(0);
    expect(limit.take("g", PROPOSE)).toBeGreaterThan(0);
  });

  it("names the bucket that ran out", () => {
    const calls = limiter(1).full;
    expect(calls.take("g", CALL)).toBeNull();
    expect(calls.take("g", CALL)).toMatchObject({ bucket: "calls" });
    expect(limiter(1).full.take("g", JSON.stringify([JSON.parse(CALL), JSON.parse(CALL)]))).toMatchObject({ bucket: "batch" });
    const free = limiter(1).full;
    expect(free.take("g", message("ping"))).toBeNull();
    expect(free.take("g", message("ping"))).toBeNull();
    expect(free.take("g", message("ping"))).toMatchObject({ bucket: "free" });
    const probes = limiter(100, 0).full;
    expect(probes.take("g", PROPOSE)).toMatchObject({ bucket: "proposals" });
  });

  it("ignores malformed entries without a failure path", () => {
    const { limit } = limiter(100);
    for (const body of ["null", "1", '"x"', "{}", '{"method":1}', '{"method":"tools/call","params":null}', '{"method":"tools/call","params":[]}', "[null,1,\"x\",[]]"]) {
      expect(limit.take("g", body), body).toBe(0);
    }
  });
});

describe("POST /mcp under load", () => {
  const fixtures: AppFixture[] = [];
  afterEach(() => {
    for (const f of fixtures.splice(0)) f.close();
  });

  async function grant(limits: Record<string, number>): Promise<{ f: AppFixture; headers: Record<string, string> }> {
    const f = await accessApp(["acme"], { config: { limits } });
    fixtures.push(f);
    f.person("anna@example.org", ["acme"], ["read", "propose"]);
    return { f, headers: { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.mcp }) } };
  }

  const JSON_RPC = { "content-type": "application/json", accept: "application/json, text/event-stream" };

  function postTo(f: AppFixture, headers: Record<string, string>) {
    return (method: string, extra: Record<string, string> = {}) =>
      f.app.request("/mcp", { method: "POST", headers: { ...headers, ...extra, ...JSON_RPC }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }) });
  }

  it("connects 13 parallel clients on one grant, whose handshakes leave the calls alone (practice test: 3 of 13 lost)", async () => {
    const { f, headers } = await grant({ grant_requests_per_minute: 20 });
    const clients = await Promise.all(Array.from({ length: 13 }, () => mcpClient(f.app, headers)));
    const tools = await Promise.all(clients.map((c) => c.listTools()));
    expect(tools.every((t) => t.tools.length > 0)).toBe(true);
    const calls = await Promise.all(clients.map((c) => c.callTool({ name: "scopes", arguments: {} }).then(() => "ok", () => "limited")));
    expect(calls).toEqual(Array.from({ length: 13 }, () => "ok"));
  });

  it("answers an exhausted grant with status, header and a body an agent can act on, whatever session id it invents", async () => {
    const { f, headers } = await grant({ grant_requests_per_minute: 1 });
    const post = postTo(f, headers);
    expect((await post("tools/list")).status).toBe(200);
    expect((await post("tools/call")).status).toBe(200);
    const limited = await post("tools/call");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(await body(limited)).toMatchObject({ error: "rate-limited", retry_after_s: 60 });
    expect((await post("tools/list")).status).toBe(200);
    expect((await post("tools/call", { "mcp-session-id": "session-aaaaaaaaaaaa" })).status).toBe(429);
  });

  it("refuses the 601st message of a grant, however many session ids it sends", async () => {
    const { f, headers } = await grant({});
    const post = postTo(f, headers);
    const ids = [undefined, "session-aaaaaaaaaaaa", "session-bbbbbbbbbbbb"];
    const session = (i: number): Record<string, string> => {
      const id = ids[i % ids.length];
      return id === undefined ? {} : { "mcp-session-id": id };
    };
    for (let i = 0; i < 600; i++) expect((await post("tools/call", session(i))).status, `message ${String(i + 1)}`).toBe(200);
    expect((await post("tools/call", { "mcp-session-id": "session-cccccccccccc" })).status).toBe(429);
  });

  it("ends the free methods at twice the grant's budget, with a 429", async () => {
    const { f, headers } = await grant({ grant_requests_per_minute: 1 });
    const post = postTo(f, headers);
    expect((await post("tools/list")).status).toBe(200);
    expect((await post("initialize")).status).not.toBe(429);
    const limited = await post("ping");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("30");
  });

  it("issues no session id: the transport is stateless and no bucket reads it", async () => {
    const { f, headers } = await grant({});
    const answer = await f.app.request("/mcp", {
      method: "POST",
      headers: { ...headers, ...JSON_RPC },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } }),
    });
    expect(answer.status).toBe(200);
    expect(answer.headers.get("mcp-session-id")).toBeNull();
    const client = await mcpClient(f.app, headers);
    expect((await client.callTool({ name: "scopes", arguments: {} })).isError).not.toBe(true);
  });

  it("charges a batch per message end to end", async () => {
    const { f, headers } = await grant({ grant_requests_per_minute: 3 });
    const call = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "scopes", arguments: {} } });
    const post = (n: number) =>
      f.app.request("/mcp", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify(Array.from({ length: n }, (_, i) => call(i + 1))),
      });
    expect((await post(4)).status).toBe(429);
  });

  const posting = (f: AppFixture, headers: Record<string, string>) => (payload: string) =>
    f.app.request("/mcp", { method: "POST", headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: payload });
  const scopesCall = (id: number): Record<string, unknown> => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "scopes", arguments: {} } });

  it("advises by what ran out: a single message is not told to split a batch", async () => {
    const { f, headers } = await grant({ grant_requests_per_minute: 1 });
    const post = posting(f, headers);
    expect((await post(JSON.stringify(scopesCall(1)))).status).toBe(200);
    const single = await post(JSON.stringify(scopesCall(2)));
    expect(single.status).toBe(429);
    expect(String((await body(single)).remedy)).not.toContain("split");

    const batched = await grant({ grant_requests_per_minute: 1 });
    const batch = await posting(batched.f, batched.headers)(JSON.stringify([scopesCall(1), scopesCall(2)]));
    expect(batch.status).toBe(429);
    expect(String((await body(batch)).remedy)).toContain("split");
  });

  it("refuses the largest body of entries the route lets through cheaply, and tells why", async () => {
    const { f, headers } = await grant({ grant_requests_per_minute: 600 });
    const payload = `[${Array.from({ length: 131_000 }, () => "0").join(",")}]`;
    const started = performance.now();
    const answer = await posting(f, headers)(payload);
    expect(performance.now() - started).toBeLessThan(500);
    expect(answer.status).toBe(429);
    expect(String((await body(answer)).remedy)).toContain("100 messages");
  });

  it("refuses the eleventh propose_rule of a POST before any of them runs", async () => {
    const { f, headers } = await grant({ grant_requests_per_minute: 600 });
    const proposals = Array.from({ length: 11 }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name: "propose_rule", arguments: proposalBody() } }));
    const answer = await posting(f, headers)(JSON.stringify(proposals));
    expect(answer.status).toBe(429);
    expect(String((await body(answer)).remedy)).toContain("10 propose_rule");
    expect(f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM rule").get()).toEqual({ n: 0 });
  });

  it("does not charge a refused origin", async () => {
    const { f, headers } = await grant({ grant_requests_per_minute: 1 });
    const post = (origin?: string) =>
      f.app.request("/mcp", {
        method: "POST",
        headers: { ...headers, ...(origin === undefined ? {} : { origin }), "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }),
      });
    expect((await post("https://evil.example")).status).toBe(403);
    expect((await post()).status).toBe(200);
  });
});

describe("proposal probes over both channels", () => {
  const fixtures: AppFixture[] = [];
  afterEach(() => {
    for (const f of fixtures.splice(0)) f.close();
  });

  const ANNA = "anna@example.org";
  const BOB = "bob@example.org";

  async function setup(): Promise<{ f: AppFixture; rest: (email?: string) => Promise<Response>; mcp: (payload: unknown) => Promise<Response>; rules: () => number }> {
    const f = await accessApp(["acme"], { config: { limits: { requests_per_minute: 1000, grant_requests_per_minute: 3 } } });
    fixtures.push(f);
    storeSources(f);
    for (const email of [ANNA, BOB]) f.person(email, ["acme"], ["read", "propose"]);
    const mcpJwt = await f.sign({ email: ANNA }, { aud: AUD.mcp });
    return {
      f,
      rest: async (email = ANNA) =>
        f.app.request("/v1/proposals", {
          method: "POST",
          headers: { "cf-access-jwt-assertion": await f.sign({ email }, { aud: AUD.api }), "content-type": "application/json" },
          body: JSON.stringify(proposalBody()),
        }),
      mcp: async (payload) =>
        f.app.request("/mcp", {
          method: "POST",
          headers: { "cf-access-jwt-assertion": mcpJwt, "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify(payload),
        }),
      rules: () => (f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM rule").get() as { n: number }).n,
    };
  }

  const propose = (id = 1): Record<string, unknown> => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "propose_rule", arguments: proposalBody() } });

  it("shares one budget per grant between POST /v1/proposals and propose_rule; another grant keeps its own", async () => {
    const { f, rest, mcp, rules } = await setup();
    expect((await rest()).status).toBe(201);
    expect((await mcp(propose())).status).toBe(200);
    expect((await rest()).status).toBe(201);
    expect(rules()).toBe(3);

    const limited = await rest();
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("20");
    expect(await body(limited)).toMatchObject({ error: "rate-limited", retry_after_s: 20, remedy: expect.any(String) as unknown });
    expect((await mcp(propose())).status).toBe(429);
    expect(rules()).toBe(3);
    expect(f.logs.filter((line) => line.includes('"event":"access-denied"') && line.includes('"code":"rate-limited"'))).toHaveLength(2);

    expect((await rest(BOB)).status).toBe(201);
  });

  it("allows 60 failed quotes a minute per grant, on both channels together", async () => {
    let at = NOW.getTime();
    const f = await accessApp(["acme"], { now: () => new Date(at) });
    fixtures.push(f);
    storeSources(f);
    for (const email of [ANNA, BOB]) f.person(email, ["acme"], ["read", "propose"]);
    const wrong = proposalBody({ source: { kind: "mail", id: "mail:<abc@example.org>", quote: "Dieser Satz steht in keiner gespeicherten Quelle." } });
    const rest = async (email: string, payload: unknown): Promise<Response> =>
      f.app.request("/v1/proposals", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": await f.sign({ email }, { aud: AUD.api }), "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
    const mcpJwt = await f.sign({ email: ANNA }, { aud: AUD.mcp });
    const mcp = async (): Promise<Response> =>
      f.app.request("/mcp", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": mcpJwt, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "propose_rule", arguments: wrong } }),
      });

    for (let i = 0; i < 30; i++) expect((await rest(ANNA, wrong)).status).toBe(422);
    for (let i = 0; i < 30; i++) expect((await mcp()).status).toBe(200);
    const limited = await rest(ANNA, wrong);
    expect(limited.status).toBe(429);
    expect(await body(limited)).toMatchObject({ error: "rate-limited", retry_after_s: 1 });
    expect((await mcp()).status).toBe(429);
    expect((await rest(ANNA, proposalBody())).status, "a right quote waits too").toBe(429);
    expect((await rest(BOB, wrong)).status, "another grant keeps its own").toBe(422);
    at += 1000;
    expect((await rest(ANNA, proposalBody())).status).toBe(201);
    expect((await rest(ANNA, proposalBody({ statement: "A right quote spends no refusal, so this one passes too." }))).status).toBe(201);
  });

  it("stops a batch at the failed-quote bucket, and each propose_rule of a batch gives the loop a turn", async () => {
    const f = await accessApp(["acme"], { config: { limits: { requests_per_minute: 4 } } });
    fixtures.push(f);
    storeSources(f);
    f.person(ANNA, ["acme"], ["read", "propose"]);
    const wrong = proposalBody({ source: { kind: "mail", id: "mail:<abc@example.org>", quote: "Dieser Satz steht in keiner gespeicherten Quelle." } });
    const jwt = await f.sign({ email: ANNA }, { aud: AUD.mcp });
    const entries = Array.from({ length: 10 }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name: "propose_rule", arguments: wrong } }));
    let turns = 0;
    let running = true;
    const count = (): void => {
      turns += 1;
      if (running) setImmediate(count);
    };
    setImmediate(count);
    const response = await f.app.request("/mcp", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(entries),
    });
    running = false;
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text.match(/quote-not-found/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
    expect(text.split('\\"error\\":\\"quote-not-found').length - 1).toBe(4);
    expect(text.split('\\"error\\":\\"rate-limited').length - 1).toBe(6);
    expect(turns).toBeGreaterThanOrEqual(10);
  });

  it("refuses a link over 2048 characters before it reaches the secret scan", async () => {
    const f = await accessApp(["acme"]);
    fixtures.push(f);
    storeSources(f);
    const token = serviceBearer(f, ["acme"], ["read", "propose"]).token;
    const link = `https://a.example/${".".repeat(2100)}x`;
    expect((await postProposal(f, token, proposalBody({ source: { kind: "manual", quote: "Ein Zitat", link } }))).status).toBe(400);
  });

  it("charges each propose_rule of a batch before any of them runs", async () => {
    const { rest, mcp, rules } = await setup();
    expect((await rest()).status).toBe(201);
    expect((await mcp([propose(1), propose(2), propose(3)])).status).toBe(429);
    expect(rules()).toBe(1);
    expect((await rest()).status).toBe(429);
  });

  it("leaves the budget alone for other MCP tools", async () => {
    const { rest, mcp } = await setup();
    const scopes = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "scopes", arguments: {} } };
    for (let i = 0; i < 3; i++) expect((await mcp(scopes)).status).toBe(200);
    expect((await mcp(scopes)).status).toBe(429);
    for (let i = 0; i < 3; i++) expect((await rest()).status).toBe(201);
  });
});
