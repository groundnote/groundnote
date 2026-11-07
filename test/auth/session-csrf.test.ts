import { describe, expect, it } from "vitest";
import { csrfPasses, csrfToken } from "../../src/auth/csrf.js";
import { SESSION_LIFETIME_S, signSession, verifySession } from "../../src/auth/session.js";
import { randomSecret } from "../support/secrets.js";

const NOW = new Date("2026-11-05T12:00:00Z");

describe("dev session cookie", () => {
  it("round-trips the identity until it expires", () => {
    const secret = randomSecret();
    const cookie = signSession("dev@example.org", secret, NOW);
    expect(verifySession(cookie, secret, NOW)).toBe("dev@example.org");
    expect(verifySession(cookie, secret, new Date(NOW.getTime() + SESSION_LIFETIME_S * 1000))).toBeUndefined();
    expect(verifySession(cookie, randomSecret(), NOW)).toBeUndefined();
  });

  it("rejects tampered and malformed values", () => {
    const secret = randomSecret();
    const [, signature] = signSession("dev@example.org", secret, NOW).split(".");
    const forged = `${Buffer.from(JSON.stringify({ sub: "eve@example.org", exp: 9e9 })).toString("base64url")}.${signature ?? ""}`;
    expect(verifySession(forged, secret, NOW)).toBeUndefined();
    expect(verifySession("garbage", secret, NOW)).toBeUndefined();
    expect(verifySession("a.b.c", secret, NOW)).toBeUndefined();
  });
});

describe("csrf", () => {
  const secret = randomSecret();
  const base = { publicUrl: "https://groundnote.example.org", secret, identity: "anna@example.org" };
  const token = csrfToken(secret, "anna@example.org");

  it("needs same origin and the token", () => {
    expect(csrfPasses({ ...base, origin: "https://groundnote.example.org", secFetchSite: undefined, token })).toBe(true);
    expect(csrfPasses({ ...base, origin: undefined, secFetchSite: "same-origin", token })).toBe(true);
    expect(csrfPasses({ ...base, origin: "https://evil.example", secFetchSite: "same-origin", token })).toBe(false);
    expect(csrfPasses({ ...base, origin: undefined, secFetchSite: undefined, token })).toBe(false);
    expect(csrfPasses({ ...base, origin: undefined, secFetchSite: "cross-site", token })).toBe(false);
    expect(csrfPasses({ ...base, origin: "null", secFetchSite: "same-origin", token })).toBe(false);
    expect(csrfPasses({ ...base, origin: "https://groundnote.example.org", secFetchSite: undefined, token: undefined })).toBe(false);
    expect(
      csrfPasses({ ...base, origin: "https://groundnote.example.org", secFetchSite: undefined, token: csrfToken(secret, "bob@example.org") }),
    ).toBe(false);
  });
});
