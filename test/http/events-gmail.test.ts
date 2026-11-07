import { Hono } from "hono";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseConfig, type Config } from "../../src/config/file.js";
import { pendingOf, type Owner } from "../../src/connectors/runtime/state.js";
import type { Db } from "../../src/db/connection.js";
import { FeederCounters } from "../../src/feeders/ops-tables.js";
import { toErrorResponse } from "../../src/http/errors.js";
import { gmailPushAudience, registerGmailEvents, GMAIL_EVENTS_BODY_LIMIT } from "../../src/http/routes/events-gmail.js";
import { jsonLogger } from "../../src/log.js";
import { opsDbWith } from "../helpers/migrate-with.js";
import { validConfig } from "../support/config.js";

const AT = new Date("2026-11-05T12:00:00.000Z");
const PATH = "/v1/events/gmail/gmail-one";
const PUSHER = "push@acme-mail.iam.gserviceaccount.com";
const AUDIENCE = "https://groundnote.example.org/v1/events/gmail/gmail-one";
const PUSH_BODY = JSON.stringify({ message: { data: Buffer.from('{"emailAddress":"anna@example.org","historyId":"1005"}').toString("base64"), messageId: "1", publishTime: AT.toISOString() }, subscription: "projects/acme-mail/subscriptions/gmail-push" });

type Key = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
let googleKey: Key;
let otherKey: Key;
let keys: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const google = await generateKeyPair("RS256");
  otherKey = (await generateKeyPair("RS256")).privateKey;
  googleKey = google.privateKey;
  keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(google.publicKey)), kid: "google-1", alg: "RS256", use: "sig" }] });
});

const feeders = [
  { id: "gmail-one", kind: "gmail", mailbox: "anna@example.org", scope: "acme", client_id: "1234567890-abc.apps.googleusercontent.com", topic: "projects/acme-mail/topics/gmail-push", push_service_account: PUSHER },
  { id: "gmail-poll", kind: "gmail", mailbox: "bob@example.org", scope: "acme", client_id: "1234567890-abc.apps.googleusercontent.com" },
];

let ops: Db;
let config: Config;
let logs: string[];
let app: Hono;

beforeEach(() => {
  ops = opsDbWith([]);
  config = parseConfig({ ...validConfig(), feeders });
  logs = [];
  const log = jsonLogger((line) => logs.push(line), () => AT);
  app = new Hono();
  registerGmailEvents(app, { config, feederCounters: new FeederCounters(() => AT, log), ops: { db: ops }, keys, now: () => AT, log });
  app.onError((error) => toErrorResponse(error, { publicUrl: config.public_url, log }));
});
afterEach(() => {
  ops.close();
});

function sign(claims: JWTPayload = {}, key: Key = googleKey): Promise<string> {
  const iat = Math.floor(AT.getTime() / 1000) - 10;
  return new SignJWT({ iss: "https://accounts.google.com", aud: AUDIENCE, email: PUSHER, email_verified: true, sub: "1234567890", iat, exp: iat + 3600, ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "google-1", typ: "JWT" })
    .sign(key);
}

const post = (token: string | null, body = PUSH_BODY, path = PATH): Promise<Response> =>
  Promise.resolve(app.request(path, { method: "POST", headers: { "content-type": "application/json", ...(token === null ? {} : { authorization: `Bearer ${token}` }) }, body }));
const pending = (owner: Owner = "feeder:gmail-one"): string[] => pendingOf(ops, owner, 10);

describe("POST /v1/events/gmail/:feeder", () => {
  it("names the audience the subscription must be configured with", () => {
    expect(gmailPushAudience(config, "gmail-one")).toBe(AUDIENCE);
  });

  it.each(["https://accounts.google.com", "accounts.google.com"])("accepts a push signed by Google for the service account (iss %s) and only asks for a read", async (iss) => {
    const response = await post(await sign({ iss }));
    expect(response.status).toBe(204);
    expect(pending()).toEqual(["history"]);
    expect(ops.prepare("SELECT count(*) AS n FROM memory_cursor").get()).toEqual({ n: 0 });
  });

  it("never reads the message: a body that is no Pub/Sub envelope is as good", async () => {
    expect((await post(await sign(), "\u0000 kein JSON")).status).toBe(204);
    expect(pending()).toEqual(["history"]);
    expect(logs.join("")).not.toContain("1005");
  });

  it("a second push for the same feeder leaves one pending read", async () => {
    await post(await sign());
    await post(await sign());
    expect(pending()).toEqual(["history"]);
  });

  const forged: [string, () => Promise<string | null>][] = [
    ["a foreign key", () => sign({}, otherKey)],
    ["a wrong audience", () => sign({ aud: "https://groundnote.example.org/v1/events/gmail/gmail-poll" })],
    ["a wrong service account", () => sign({ email: "other@acme-mail.iam.gserviceaccount.com" })],
    ["an unverified email", () => sign({ email_verified: false })],
    ["a foreign issuer", () => sign({ iss: "https://evil.example.org" })],
    ["an expired token", () => sign({ iat: Math.floor(AT.getTime() / 1000) - 7200, exp: Math.floor(AT.getTime() / 1000) - 3600 })],
    ["no token", () => Promise.resolve(null)],
    ["a malformed token", () => Promise.resolve("not.a-token")],
  ];
  it.each(forged)("refuses %s with a bare 401 and asks for nothing", async (_name, token) => {
    const response = await post(await token());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(pending()).toEqual([]);
  });

  it("answers an unknown feeder and a feeder without push like a bad token", async () => {
    const good = await sign();
    const unknown = await post(good, PUSH_BODY, "/v1/events/gmail/nobody");
    const pollOnly = await post(await sign({ aud: "https://groundnote.example.org/v1/events/gmail/gmail-poll" }), PUSH_BODY, "/v1/events/gmail/gmail-poll");
    const bad = await post(await sign({}, otherKey));
    for (const response of [unknown, pollOnly, bad]) {
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
    }
    expect(pending("feeder:gmail-poll")).toEqual([]);
  });

  it("refuses a body over 64 KiB with 413 and asks for nothing", async () => {
    const response = await post(await sign(), "x".repeat(GMAIL_EVENTS_BODY_LIMIT + 1));
    expect(response.status).toBe(413);
    expect(pending()).toEqual([]);
  });

  it("stops an address that spent its refusals, before looking at the token", async () => {
    const limit = config.limits.event_rejections_per_minute;
    for (let i = 0; i < limit; i += 1) await post(null);
    const response = await post(await sign());
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).not.toBeNull();
    expect(pending()).toEqual([]);
  });
});
