import { SignJWT, generateKeyPair } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import { signSession } from "../../src/auth/session.js";
import { newServiceToken } from "../../src/ops/app.js";
import { bearerIdentity } from "../../src/db/ops-store.js";
import { NOW } from "../support/db.js";
import { accessApp, AUD, body, CHALLENGE, devApp, devEnv, PUBLIC_URL, TEAM_DOMAIN, type AppFixture } from "./fixture.js";
import { UNAUTHORIZED_REMEDY } from "../../src/http/errors.js";

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

async function access(): Promise<AppFixture> {
  const f = await accessApp();
  fixtures.push(f);
  return f;
}

function dev(): AppFixture {
  const f = devApp(devEnv());
  fixtures.push(f);
  return f;
}

function get(f: AppFixture, path: string, headers: Record<string, string> = {}): Promise<Response> {
  return Promise.resolve(f.app.request(path, { headers }));
}

async function expectUnauthorized(response: Response): Promise<void> {
  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toBe(CHALLENGE);
  expect(await body(response)).toEqual({ error: "unauthorized", remedy: UNAUTHORIZED_REMEDY });
}

/** A request that passed authentication reaches routing; no route exists yet → 404. */
async function expectAuthenticated(response: Response): Promise<void> {
  expect(response.status).toBe(404);
  expect(await body(response)).toEqual({ error: "not-found" });
}

/** An authenticated `GET /mcp` reaches the MCP route, which serves POST only → 405. */
async function expectMcpReached(response: Response): Promise<void> {
  expect(response.status).toBe(405);
  expect(await body(response)).toEqual({ error: "method-not-allowed" });
}

describe("public endpoints", () => {
  it("answers /health without credentials", async () => {
    const f = await access();
    const response = await get(f, "/health");
    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({ ok: true, service: "groundnote", instance: "example", version: "0.0.0-test" });
  });

  it("serves RFC 9728 metadata with the team domain in cloudflare-access mode", async () => {
    const f = await access();
    expect(await body(await get(f, "/.well-known/oauth-protected-resource"))).toEqual({
      resource: `${PUBLIC_URL}/mcp`,
      authorization_servers: [TEAM_DOMAIN],
      bearer_methods_supported: ["header"],
    });
  });

  it("omits authorization_servers in dev-token mode", async () => {
    const f = dev();
    expect(await body(await get(f, "/.well-known/oauth-protected-resource"))).toEqual({
      resource: `${PUBLIC_URL}/mcp`,
      bearer_methods_supported: ["header"],
    });
  });
});

describe("cloudflare-access mode", () => {
  it.each(["/mcp", "/v1/sources", "/v1/anything", "/v1/rules/acme-0001/decision"])(
    "answers 401 with the exact challenge on %s without credentials",
    async (path) => {
      const f = await access();
      await expectUnauthorized(await get(f, path));
    },
  );

  it("accepts a person JWT with the channel's AUD and an active grant", async () => {
    const f = await access();
    f.person("anna@example.org");
    const jwt = await f.sign({ email: "Anna@Example.org" }, { aud: AUD.mcp });
    await expectMcpReached(await get(f, "/mcp", { "cf-access-jwt-assertion": jwt }));
  });

  it.each([
    ["/v1/anything", AUD.mcp],
    ["/v1/anything", AUD.approval],
    ["/mcp", AUD.api],
    ["/mcp", AUD.approval],
    ["/v1/rules/acme-0001/decision", AUD.api],
    ["/v1/rules/acme-0001/decision", AUD.mcp],
  ])("rejects on %s a JWT with AUD %s", async (path, aud) => {
    const f = await access();
    f.person("anna@example.org");
    const jwt = await f.sign({ email: "anna@example.org" }, { aud });
    await expectUnauthorized(await get(f, path, { "cf-access-jwt-assertion": jwt }));
  });

  it("rejects a wrong issuer, an expired token, a future nbf and a foreign key", async () => {
    const f = await access();
    f.person("anna@example.org");
    const claims = { email: "anna@example.org" };
    const { privateKey: foreign } = await generateKeyPair("RS256");
    const tokens = [
      await f.sign(claims, { iss: "https://other.cloudflareaccess.com" }),
      await f.sign(claims, { expiresInS: -31 }),
      await f.sign(claims, { notBeforeInS: 31 }),
      await f.sign(claims, { key: foreign }),
      await f.sign(claims, { kid: "unknown" }),
    ];
    for (const jwt of tokens) {
      await expectUnauthorized(await get(f, "/v1/anything", { "cf-access-jwt-assertion": jwt }));
    }
  });

  it("honours a clock tolerance of 30 s", async () => {
    const f = await access();
    f.person("anna@example.org");
    const jwt = await f.sign({ email: "anna@example.org" }, { expiresInS: -29 });
    await expectAuthenticated(await get(f, "/v1/anything", { "cf-access-jwt-assertion": jwt }));
  });

  it("rejects HS256 and tokens without exp", async () => {
    const f = await access();
    f.person("anna@example.org");
    const nowS = Math.floor(NOW.getTime() / 1000);
    const hs256 = await new SignJWT({ email: "anna@example.org" })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(TEAM_DOMAIN)
      .setAudience(AUD.api)
      .setExpirationTime(nowS + 300)
      .sign(new TextEncoder().encode("a-shared-secret-of-sufficient-length"));
    await expectUnauthorized(await get(f, "/v1/anything", { "cf-access-jwt-assertion": hs256 }));
    await expectUnauthorized(await get(f, "/v1/anything", { "cf-access-jwt-assertion": "not.a.jwt" }));
  });

  it("answers 401 without an active grant", async () => {
    const f = await access();
    const grant = f.person("anna@example.org");
    const jwt = await f.sign({ email: "bob@example.org" });
    await expectUnauthorized(await get(f, "/v1/anything", { "cf-access-jwt-assertion": jwt }));
    f.stores.ops.disableGrant(grant.id);
    const anna = await f.sign({ email: "anna@example.org" });
    await expectUnauthorized(await get(f, "/v1/anything", { "cf-access-jwt-assertion": anna }));
    expect(f.logs.join("")).not.toContain(anna);
  });

  it("answers 401 for a JWT with neither email nor common_name", async () => {
    const f = await access();
    await expectUnauthorized(await get(f, "/v1/anything", { "cf-access-jwt-assertion": await f.sign({ sub: "x" }) }));
  });

  it("accepts an Access service token on the API channel only", async () => {
    const f = await access();
    f.service("svc.access");
    const api = await f.sign({ common_name: "svc.access", email: "" }, { aud: AUD.api });
    await expectAuthenticated(await get(f, "/v1/anything", { "cf-access-jwt-assertion": api }));

    for (const [path, aud] of [["/approval", AUD.approval], ["/v1/rules/acme-0001/decision", AUD.approval]] as const) {
      const jwt = await f.sign({ common_name: "svc.access" }, { aud });
      const response = await get(f, path, { "cf-access-jwt-assertion": jwt });
      expect(response.status).toBe(403);
      // The approval pages answer with HTML (test/approval); the JSON channels with an ErrorBody.
      if (path !== "/approval") expect(await body(response)).toEqual({ error: "channel-not-allowed" });
    }
    // On mcp a common name is an agent (D433): without an agent grant it finds none.
    await expectUnauthorized(await get(f, "/mcp", { "cf-access-jwt-assertion": await f.sign({ common_name: "svc.access" }, { aud: AUD.mcp }) }));
  });

  it("accepts a service bearer on the API channel, not on MCP", async () => {
    const f = await access();
    const token = newServiceToken();
    f.stores.ops.createGrant({ kind: "service", auth: "bearer", identity: bearerIdentity(token), scopes: ["acme"], rights: ["read"], label: null });
    await expectAuthenticated(await get(f, "/v1/anything", { authorization: `Bearer ${token}` }));
    await expectUnauthorized(await get(f, "/mcp", { authorization: `Bearer ${token}` }));
    await expectUnauthorized(await get(f, "/v1/anything", { authorization: `Bearer ${newServiceToken()}` }));
    await expectUnauthorized(await get(f, "/v1/anything", { authorization: "Bearer gn_short" }));
  });

  it("answers a valid identity without a grant exactly like a wrong token: same status, challenge and remedy", async () => {
    const f = await access();
    const noGrant = await get(f, "/v1/anything", { "cf-access-jwt-assertion": await f.sign({ email: "nobody@example.org" }) });
    const wrongToken = await get(f, "/v1/anything", { authorization: `Bearer ${newServiceToken()}` });
    const none = await get(f, "/v1/anything");
    const shapes = await Promise.all(
      [noGrant, wrongToken, none].map(async (r) => ({ status: r.status, challenge: r.headers.get("www-authenticate"), text: await r.text() })),
    );
    expect(shapes[0]).toEqual({ status: 401, challenge: CHALLENGE, text: JSON.stringify({ error: "unauthorized", remedy: UNAUTHORIZED_REMEDY }) });
    expect(shapes[1]).toEqual(shapes[0]);
    expect(shapes[2]).toEqual(shapes[0]);
    expect(UNAUTHORIZED_REMEDY).toContain("groundnote grants add --kind person --email <your email>");
  });

  it("answers 401 when a JWT and a bearer arrive together", async () => {
    const f = await access();
    f.person("anna@example.org");
    const token = newServiceToken();
    f.stores.ops.createGrant({ kind: "service", auth: "bearer", identity: bearerIdentity(token), scopes: ["acme"], rights: ["read"], label: null });
    const jwt = await f.sign({ email: "anna@example.org" });
    await expectUnauthorized(
      await get(f, "/v1/anything", { "cf-access-jwt-assertion": jwt, authorization: `Bearer ${token}` }),
    );
  });

  it("answers 413 above 256 KiB once authenticated", async () => {
    const f = await access();
    f.person("anna@example.org");
    const jwt = await f.sign({ email: "anna@example.org" });
    const response = await f.app.request("/v1/anything", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json" },
      body: "x".repeat(256 * 1024 + 1),
    });
    expect(response.status).toBe(413);
    expect(await body(response)).toEqual({ error: "payload-too-large" });
  });
});

describe("dev-token mode", () => {
  it("accepts the dev MCP bearer as the dev identity's grant", async () => {
    const f = dev();
    f.person("dev@example.org");
    const token = f.env.GROUNDNOTE_DEV_MCP_TOKEN ?? "";
    await expectMcpReached(await get(f, "/mcp", { authorization: `Bearer ${token}` }));
    await expectUnauthorized(await get(f, "/mcp", { authorization: `Bearer ${f.env.GROUNDNOTE_DEV_APPROVAL_TOKEN ?? ""}` }));
    await expectUnauthorized(await get(f, "/v1/anything", { authorization: `Bearer ${token}` }));
  });

  it("accepts a signed session cookie on the approval channel only", async () => {
    const f = dev();
    f.person("dev@example.org", ["acme"], ["read", "decide"]);
    const secret = f.env.GROUNDNOTE_SESSION_SECRET ?? "";
    const cookie = `__Host-gn_session=${signSession("dev@example.org", secret, NOW)}`;
    expect((await get(f, "/approval/rules/acme-0001", { cookie })).status).toBe(404);
    await expectUnauthorized(await get(f, "/mcp", { cookie }));
    const forged = `__Host-gn_session=${signSession("dev@example.org", "another-secret-of-thirty-two-chars!!", NOW)}`;
    expect((await get(f, "/approval", { cookie: forged })).status).toBe(401);
    const unprefixed = `gn_session=${signSession("dev@example.org", secret, NOW)}`;
    expect((await get(f, "/approval", { cookie: unprefixed })).status).toBe(401);
  });

  it("sets __Host-gn_session over https and gn_session only for an http public_url", async () => {
    const https = dev();
    const token = String(https.env.GROUNDNOTE_DEV_APPROVAL_TOKEN);
    const form = { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }).toString() };
    expect((await https.app.request("/approval/login", form)).headers.get("set-cookie")).toMatch(
      /^__Host-gn_session=[\w-]+\.[\w-]+; Max-Age=28800; Path=\/; HttpOnly; Secure; SameSite=Strict$/,
    );

    const env = devEnv();
    const http = devApp(env, ["acme"], { config: { public_url: "http://127.0.0.1:8794" } });
    fixtures.push(http);
    http.person("dev@example.org", ["acme"], ["read", "decide"]);
    const login = await http.app.request("/approval/login", { ...form, body: new URLSearchParams({ token: String(env.GROUNDNOTE_DEV_APPROVAL_TOKEN) }).toString() });
    const setCookie = login.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/^gn_session=[\w-]+\.[\w-]+; Max-Age=28800; Path=\/; HttpOnly; SameSite=Strict$/);
    expect((await http.app.request("/approval", { headers: { cookie: setCookie.split(";")[0] ?? "" } })).status).toBe(200);
  });

  it("does not accept Access JWT headers", async () => {
    const f = dev();
    f.person("dev@example.org");
    await expectUnauthorized(await get(f, "/mcp", { "cf-access-jwt-assertion": "a.b.c" }));
  });

  it("accepts service bearers on the API channel", async () => {
    const f = dev();
    const token = newServiceToken();
    f.stores.ops.createGrant({ kind: "service", auth: "bearer", identity: bearerIdentity(token), scopes: ["acme"], rights: ["read"], label: null });
    await expectAuthenticated(await get(f, "/v1/anything", { authorization: `Bearer ${token}` }));
  });
});
