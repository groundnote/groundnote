import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accessKeySet, JWKS_COOLDOWN_MS, verifyAccessJwt } from "../../src/auth/access-jwt.js";
import { NOW } from "../support/db.js";
import { accessApp, AUD, type AppFixture } from "../http/fixture.js";

const fixtures: AppFixture[] = [];
const servers: Server[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const f of fixtures.splice(0)) f.close();
  for (const s of servers.splice(0)) await new Promise((done) => s.close(done));
});

async function access(): Promise<AppFixture> {
  const f = await accessApp();
  fixtures.push(f);
  return f;
}

const request = (f: AppFixture, jwt: string) => f.app.request("/v1/anything", { headers: { "cf-access-jwt-assertion": jwt } });

describe("R5: issued-at", () => {
  it("rejects an iat further in the future than the 30 s clock tolerance", async () => {
    const f = await access();
    f.person("anna@example.org");
    expect((await request(f, await f.sign({ email: "anna@example.org" }, { issuedAtInS: 31 }))).status).toBe(401);
    expect((await request(f, await f.sign({ email: "anna@example.org" }, { issuedAtInS: 30 }))).status).toBe(404);
    expect((await request(f, await f.sign({ email: "anna@example.org" }, { issuedAtInS: -3600 }))).status).toBe(404);
  });
});

describe("R6: identity e-mails", () => {
  it.each([
    ["Kelvin sign that lowercases to k", "anna@examplK.org".replace("K", "K")],
    ["umlaut", "änna@example.org"],
    ["space", "anna @example.org"],
  ])("answers 401 for an e-mail with a %s", async (_label, email) => {
    const f = await access();
    f.person("anna@examplk.org");
    f.person("änna@example.org");
    expect((await request(f, await f.sign({ email }))).status).toBe(401);
  });

  it("still folds ASCII case", async () => {
    const f = await access();
    f.person("anna@example.org");
    expect((await request(f, await f.sign({ email: "ANNA@Example.ORG" }, { aud: AUD.api }))).status).toBe(404);
  });
});

describe("R5: JWKS fetch limits", () => {
  it("waits the explicit cooldown before refetching for an unknown kid", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwks = JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" }] });
    let fetches = 0;
    const server = createServer((req, res) => {
      fetches += 1;
      expect(req.url).toBe("/cdn-cgi/access/certs");
      res.writeHead(200, { "content-type": "application/json" }).end(jwks);
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const teamDomain = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const keys = accessKeySet(teamDomain);
    const settings = { teamDomain, keys, now: () => new Date() };
    const nowS = Math.floor(Date.now() / 1000);
    const sign = (kid: string) =>
      new SignJWT({ email: "anna@example.org" })
        .setProtectedHeader({ alg: "RS256", kid })
        .setIssuer(teamDomain)
        .setAudience("aud")
        .setIssuedAt(nowS)
        .setExpirationTime(nowS + 3600)
        .sign(privateKey);

    expect(await verifyAccessJwt(await sign("k1"), "aud", settings)).toEqual({ auth: "email", identity: "anna@example.org" });
    expect(fetches).toBe(1);
    const unknown = await sign("forged");
    expect(await verifyAccessJwt(unknown, "aud", settings)).toBeUndefined();
    vi.setSystemTime(NOW.getTime() + 31_000);
    expect(await verifyAccessJwt(unknown, "aud", settings)).toBeUndefined();
    expect(fetches).toBe(1);
    vi.setSystemTime(NOW.getTime() + JWKS_COOLDOWN_MS + 1);
    expect(await verifyAccessJwt(unknown, "aud", settings)).toBeUndefined();
    expect(fetches).toBe(2);
  });
});
