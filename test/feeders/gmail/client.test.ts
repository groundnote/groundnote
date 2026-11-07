import { describe, expect, it } from "vitest";
import { gmailClient } from "../../../src/feeders/gmail/client.js";
import type { FetchLike } from "../../../src/feeders/provider-http.js";
import { recording } from "../../support/feeders.js";
import { API, json, TOKEN_URL } from "./fake-gmail.js";

const AT = new Date("2026-11-05T12:00:00.000Z");
const SECRET = "client-secret-value";
const REFRESH = "refresh-token-value";

/** Answers in order per path; throws on any URL it was not given, so nothing reaches a real service. */
function scripted(answers: Record<string, (() => Response)[]>): { fetch: FetchLike; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: FetchLike = (url, init) => {
    calls.push({ url, init });
    const key = url === TOKEN_URL ? "token" : new URL(url).pathname.slice(new URL(API).pathname.length);
    const next = answers[key]?.shift();
    if (next === undefined) throw new Error(`unexpected URL ${url}`);
    return Promise.resolve(next());
  };
  return { fetch, calls };
}

const token = (): Response => json(recording("gmail/token.json"));

function client(fetch: FetchLike, now: () => Date = () => AT) {
  return gmailClient({ clientId: "1234567890-abc.apps.googleusercontent.com", clientSecret: SECRET, refreshToken: REFRESH, fetch, now });
}

describe("gmailClient", () => {
  it("gets a token with the refresh token and keeps it until shortly before it expires", async () => {
    let now = AT;
    const profile = (): Response => json(recording("gmail/profile.json"));
    const { fetch, calls } = scripted({ token: [token, token], profile: [profile, profile, profile] });
    const gmail = client(fetch, () => now);
    expect(await gmail.profileHistoryId()).toEqual({ ok: true, value: "1000" });
    now = new Date(AT.getTime() + 3000 * 1000);
    await gmail.profileHistoryId();
    expect(calls.filter((c) => c.url === TOKEN_URL)).toHaveLength(1);
    now = new Date(AT.getTime() + 3540 * 1000);
    await gmail.profileHistoryId();
    expect(calls.filter((c) => c.url === TOKEN_URL)).toHaveLength(2);
    const form = new URLSearchParams(calls[0]?.init.body as string);
    expect(Object.fromEntries(form)).toEqual({ client_id: "1234567890-abc.apps.googleusercontent.com", client_secret: SECRET, refresh_token: REFRESH, grant_type: "refresh_token" });
    expect(calls[1]?.init.headers).toMatchObject({ authorization: "Bearer ya29.test-access-token" });
    expect(calls.every((c) => c.init.redirect === "error")).toBe(true);
  });

  it("tries once more with a new token after a 401, then reports auth-failed", async () => {
    const { fetch } = scripted({ token: [token, token], profile: [() => json("{}", 401), () => json("{}", 401)] });
    expect(await client(fetch).profileHistoryId()).toEqual({ ok: false, kind: "auth-failed" });
  });

  it("reads a 403 by its reason: a usage limit waits, a missing scope is a refused key", async () => {
    const limited = (): Response => json(recording("gmail/rate-limited.json"), 403, { "retry-after": "30" });
    const forbidden = (): Response => json(recording("gmail/forbidden.json"), 403);
    const { fetch } = scripted({ token: [token], profile: [limited, forbidden] });
    const gmail = client(fetch);
    expect(await gmail.profileHistoryId()).toEqual({ ok: false, kind: "rate-limited", retry: { afterS: 30 } });
    expect(await gmail.profileHistoryId()).toEqual({ ok: false, kind: "auth-failed" });
  });

  it("treats 429 and a 5xx with Retry-After as a wait, another 5xx as unreachable, a revoked refresh token as auth-failed", async () => {
    const { fetch } = scripted({ token: [token], profile: [() => json("{}", 429, { "retry-after": "5" }), () => json("{}", 503, { "retry-after": "7" }), () => json("{}", 500)] });
    const gmail = client(fetch);
    expect(await gmail.profileHistoryId()).toEqual({ ok: false, kind: "rate-limited", retry: { afterS: 5 } });
    expect(await gmail.profileHistoryId()).toEqual({ ok: false, kind: "rate-limited", retry: { afterS: 7 } });
    expect(await gmail.profileHistoryId()).toEqual({ ok: false, kind: "unreachable", code: "http-500" });
    const revoked = scripted({ token: [() => json('{"error":"invalid_grant"}', 400)] });
    expect(await client(revoked.fetch).profileHistoryId()).toEqual({ ok: false, kind: "auth-failed" });
  });

  it("pages history in order, asks for both change types, and names a first-page 404 history-expired", async () => {
    const { fetch, calls } = scripted({
      token: [token],
      history: [() => json(recording("gmail/history-page-1.json")), () => json(recording("gmail/history-page-2.json")), () => json("{}", 404)],
    });
    const gmail = client(fetch);
    expect(await gmail.history("1000")).toEqual({
      ok: true,
      value: {
        historyId: "1010",
        changes: [
          { type: "added", id: "18f0a1b2c3d4e5f6", labels: ["UNREAD", "INBOX", "CATEGORY_PERSONAL"] },
          { type: "added", id: "18f0a1b2c3d4e5f7", labels: ["DRAFT"] },
          { type: "deleted", id: "18f0a1b2c3d4e5f0" },
        ],
      },
    });
    const first = new URL(calls[1]?.url ?? "");
    expect(first.searchParams.getAll("historyTypes")).toEqual(["messageAdded", "messageDeleted"]);
    expect(first.searchParams.get("startHistoryId")).toBe("1000");
    expect(new URL(calls[2]?.url ?? "").searchParams.get("pageToken")).toBe("page-2");
    expect(await gmail.history("5")).toEqual({ ok: false, kind: "history-expired" });
  });

  it("decodes a raw message from base64url and reports a deleted one as not-found", async () => {
    const bytes = Buffer.from("Subject: Test\r\n\r\nHallo ÿ>?", "utf8");
    const { fetch, calls } = scripted({
      token: [token],
      "messages/18f0a1b2c3d4e5f6": [() => json(JSON.stringify({ id: "18f0a1b2c3d4e5f6", labelIds: ["INBOX"], raw: bytes.toString("base64url") }))],
      "messages/18f0a1b2c3d4e5f7": [() => json("{}", 404)],
    });
    const gmail = client(fetch);
    const answer = await gmail.rawMessage("18f0a1b2c3d4e5f6");
    expect(answer.ok ? Buffer.from(answer.value.bytes).equals(bytes) : answer).toBe(true);
    expect(answer.ok && answer.value.labels).toEqual(["INBOX"]);
    expect(new URL(calls[1]?.url ?? "").searchParams.get("format")).toBe("raw");
    expect(await gmail.rawMessage("18f0a1b2c3d4e5f7")).toEqual({ ok: false, kind: "not-found" });
    expect(await gmail.rawMessage("../profile")).toEqual({ ok: false, kind: "invalid" });
  });

  it("refuses an answer over the size limit without reading it to the end", async () => {
    const huge = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(8 * 1024 * 1024));
      },
    });
    const { fetch } = scripted({ token: [token], profile: [() => new Response(huge, { status: 200 })] });
    expect(await client(fetch).profileHistoryId()).toEqual({ ok: false, kind: "unreachable", code: "answer-too-large" });
  });
});
