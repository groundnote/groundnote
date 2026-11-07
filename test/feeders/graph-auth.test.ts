import { constants, generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { appTokens, clientAssertion, ownsMailbox, pollDeviceCode, refreshDelegated, startDeviceCode } from "../../src/feeders/graph-client.js";
import { json } from "../support/feeders.js";
import { fakeGraph, MAILBOX, TENANT } from "../support/graph.js";

const CLIENT = "00000000-0000-4000-8000-000000000002";
const TOKEN_PATH = `/${TENANT}/oauth2/v2.0/token`;
const NOW = new Date("2026-11-07T10:00:00.000Z");
const error = (code: string, codes: number[] = []): Response => new Response(JSON.stringify({ error: code, error_codes: codes }), { status: 400 });
const part = (jwt: string, i: number): Record<string, unknown> => JSON.parse(Buffer.from(jwt.split(".")[i] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;

describe("way 1: app-only tokens", () => {
  it("a certificate sends a PS256 assertion for the token endpoint, signed by the key, and no secret", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const graph = fakeGraph();
    const tokens = appTokens({ tenantId: TENANT, clientId: CLIENT, credential: { kind: "certificate", privateKey, x5tS256: "thumb" }, fetch: graph.fetch, now: () => NOW });
    expect(await tokens()).toMatchObject({ ok: true, expiresInS: 3600 });
    const form = new URLSearchParams(graph.to("POST", TOKEN_PATH)[0]?.body ?? "");
    expect(form.get("client_secret")).toBeNull();
    expect(form.get("client_assertion_type")).toBe("urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
    const assertion = form.get("client_assertion") ?? "";
    expect(part(assertion, 0)).toEqual({ alg: "PS256", typ: "JWT", "x5t#S256": "thumb" });
    expect(part(assertion, 1)).toMatchObject({ aud: `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`, iss: CLIENT, sub: CLIENT, nbf: NOW.getTime() / 1000, exp: NOW.getTime() / 1000 + 600 });
    const [header, payload, signature] = assertion.split(".");
    const valid = verify("sha256", Buffer.from(`${header ?? ""}.${payload ?? ""}`), { key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, Buffer.from(signature ?? "", "base64url"));
    expect(valid).toBe(true);
  });

  it("two assertions never share a jti", () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const a = clientAssertion({ tenantId: TENANT, clientId: CLIENT, privateKey, x5tS256: "t", now: NOW });
    const b = clientAssertion({ tenantId: TENANT, clientId: CLIENT, privateKey, x5tS256: "t", now: NOW });
    expect(part(a, 1).jti).not.toBe(part(b, 1).jti);
  });
});

describe("way 2: delegated tokens", () => {
  it.each([
    [[70008], "token-expired"],
    [[700082], "token-expired"],
    [[50173], "token-revoked"],
    [[65001], "consent-missing"],
    [[53003], "interaction-required"],
    [[99999], "login-required"],
  ])("invalid_grant with %j is %s", async (codes, expected) => {
    const graph = fakeGraph();
    graph.on("POST", TOKEN_PATH, () => error("invalid_grant", codes));
    expect(await refreshDelegated({ tenantId: TENANT, clientId: CLIENT, refreshToken: "r", chats: true, fetch: graph.fetch })).toEqual({ ok: false, kind: "login", code: expected });
  });

  it("a refresh sends no secret and returns the rotated refresh token", async () => {
    const graph = fakeGraph();
    graph.on("POST", TOKEN_PATH, () => json(JSON.stringify({ access_token: "a", expires_in: 3600, refresh_token: "r2" })));
    expect(await refreshDelegated({ tenantId: TENANT, clientId: CLIENT, refreshToken: "r1", chats: false, fetch: graph.fetch })).toEqual({ ok: true, accessToken: "a", expiresInS: 3600, refreshToken: "r2", tenantId: null, userId: null });
    const form = new URLSearchParams(graph.to("POST", TOKEN_PATH)[0]?.body ?? "");
    expect([form.get("grant_type"), form.get("refresh_token"), form.get("client_secret")]).toEqual(["refresh_token", "r1", null]);
    // Without chats the token never asks for Chat.Read.
    expect(form.get("scope")).toBe("openid offline_access https://graph.microsoft.com/Mail.Read");
  });

  it("a device-code state has no meaning for a refresh and is auth-failed", async () => {
    const graph = fakeGraph();
    graph.on("POST", TOKEN_PATH, () => error("authorization_pending"));
    expect(await refreshDelegated({ tenantId: TENANT, clientId: CLIENT, refreshToken: "r", chats: true, fetch: graph.fetch })).toEqual({ ok: false, kind: "auth-failed" });
  });

  it("refuses a device code whose verification page is not https", async () => {
    const graph = fakeGraph();
    graph.on("POST", `/${TENANT}/oauth2/v2.0/devicecode`, () => json(JSON.stringify({ device_code: "d", user_code: "u", verification_uri: "http://evil.example.org", expires_in: 900, interval: 5 })));
    expect(await startDeviceCode({ tenantId: TENANT, clientId: CLIENT, chats: true, fetch: graph.fetch })).toEqual({ ok: false, kind: "invalid" });
  });

  it.each([
    ["authorization_pending", "pending"],
    ["slow_down", "slow-down"],
    ["authorization_declined", "declined"],
    ["expired_token", "expired"],
    ["bad_verification_code", "expired"],
  ])("a device poll answering %s is %s", async (code, kind) => {
    const graph = fakeGraph();
    graph.on("POST", TOKEN_PATH, () => error(code));
    expect(await pollDeviceCode({ tenantId: TENANT, clientId: CLIENT, deviceCode: "d", fetch: graph.fetch })).toEqual({ ok: false, kind });
  });

  it("owns the mailbox only when both inbox ids are equal; a 403 on the named mailbox is not owned", async () => {
    const graph = fakeGraph();
    graph.on("GET", "/me/mailFolders/inbox", () => json(JSON.stringify({ id: "inbox-a" })));
    let named: Response = json(JSON.stringify({ id: "inbox-a" }));
    graph.on("GET", `/users/${encodeURIComponent(MAILBOX)}/mailFolders/inbox`, () => named);
    expect(await ownsMailbox({ accessToken: "a", mailbox: MAILBOX, fetch: graph.fetch })).toEqual({ ok: true, own: true });
    named = new Response(null, { status: 403 });
    expect(await ownsMailbox({ accessToken: "a", mailbox: MAILBOX, fetch: graph.fetch })).toEqual({ ok: true, own: false });
    named = json(JSON.stringify({ id: "inbox-b" }));
    expect(await ownsMailbox({ accessToken: "a", mailbox: MAILBOX, fetch: graph.fetch })).toEqual({ ok: true, own: false });
  });
});
