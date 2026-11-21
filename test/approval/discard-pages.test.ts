import { afterEach, describe, expect, it } from "vitest";
import { csrfToken } from "../../src/auth/csrf.js";
import type { Db } from "../../src/db/connection.js";
import { draftDiscardPolicy } from "../../src/decision/discard-attest.js";
import { DiscardFilter } from "../../src/trust/discard-schemas.js";
import { accessApp, AUD, PUBLIC_URL, type AppFixture } from "../http/fixture.js";
import { NOW } from "../support/db.js";

// The discard policies on the approval page (approval-modes.md §17, D465): a person with `decide` attests and revokes
// with CSRF; a grant without `decide`, a missing token and a foreign origin are refused. Invented names only.

const ANNA = "anna@example.org";
const BEN = "ben@example.org";
const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

interface Setup {
  f: AppFixture;
  acme: Db;
  get(path: string, email?: string): Promise<Response>;
  post(path: string, fields: Record<string, string>, options?: { email?: string; origin?: string }): Promise<Response>;
}

async function setup(): Promise<Setup> {
  const f = await accessApp(["acme", "beta"], { config: { limits: { requests_per_minute: 1000 } } });
  fixtures.push(f);
  f.person(ANNA, ["acme"], ["read", "decide"]);
  f.person(BEN, ["acme"], ["read"]);
  const jwt = async (email: string) => f.sign({ email }, { aud: AUD.approval });
  return {
    f,
    acme: f.stores.scopes.open("acme"),
    get: async (path, email = ANNA) => f.app.request(path, { headers: { "cf-access-jwt-assertion": await jwt(email) } }),
    post: async (path, fields, options = {}) =>
      f.app.request(path, {
        method: "POST",
        headers: { "cf-access-jwt-assertion": await jwt(options.email ?? ANNA), "content-type": "application/x-www-form-urlencoded", origin: options.origin ?? PUBLIC_URL },
        body: new URLSearchParams(fields).toString(),
      }),
  };
}

const csrfOf = (s: Setup, email = ANNA) => csrfToken(String(s.f.env.GROUNDNOTE_SESSION_SECRET), email);
const FILTER = DiscardFilter.parse({ exception: "volume", source_kind: "mail" });

describe("/approval/discard-policies (§17, D465)", () => {
  it("shows a draft with its dry run and attests it with CSRF and decide, as the person on the page", async () => {
    const s = await setup();
    const policy = draftDiscardPolicy(s.acme, "acme", FILTER, NOW);
    const page = await (await s.get("/approval/discard-policies?scope=acme")).text();
    expect(page).toContain("It would reject <strong>0</strong> open proposals now.");
    expect(page).toContain(`<input type="hidden" name="policy_sha256" value="${policy.policy_sha256}">`);
    const fields = { scope: "acme", policy_sha256: policy.policy_sha256, dry_run_count: "0" };
    expect((await s.post(`/approval/discard-policies/${String(policy.id)}/attest`, fields)).status).toBe(403);
    expect((await s.post(`/approval/discard-policies/${String(policy.id)}/attest`, { ...fields, csrf: csrfOf(s, BEN) }, { email: BEN })).status).toBe(403);
    expect((await s.post(`/approval/discard-policies/${String(policy.id)}/attest`, { ...fields, csrf: csrfOf(s) }, { origin: "https://evil.example.org" })).status).toBe(403);
    expect((await s.post(`/approval/discard-policies/${String(policy.id)}/attest`, { ...fields, dry_run_count: "4", csrf: csrfOf(s) })).status).toBe(409);
    expect(s.acme.prepare("SELECT count(*) FROM discard_policy_attestation").pluck().get()).toBe(0);
    expect((await s.post(`/approval/discard-policies/${String(policy.id)}/attest`, { ...fields, csrf: csrfOf(s) })).status).toBe(303);
    expect(s.acme.prepare("SELECT attested_by_identity, via, dry_run_count FROM discard_policy_attestation").get()).toEqual({ attested_by_identity: ANNA, via: "approval", dry_run_count: 0 });
  });

  it("revokes an attested policy with CSRF and decide only", async () => {
    const s = await setup();
    const policy = draftDiscardPolicy(s.acme, "acme", FILTER, NOW);
    expect((await s.post(`/approval/discard-policies/${String(policy.id)}/revoke`, { scope: "acme", csrf: csrfOf(s) })).status).toBe(409);
    await s.post(`/approval/discard-policies/${String(policy.id)}/attest`, { scope: "acme", policy_sha256: policy.policy_sha256, dry_run_count: "0", csrf: csrfOf(s) });
    expect((await s.post(`/approval/discard-policies/${String(policy.id)}/revoke`, { scope: "acme", csrf: csrfOf(s, BEN) }, { email: BEN })).status).toBe(403);
    expect((await s.post(`/approval/discard-policies/${String(policy.id)}/revoke`, { scope: "acme", csrf: csrfOf(s) })).status).toBe(303);
    expect(s.acme.prepare("SELECT revoked_by_identity, via FROM discard_policy_revocation").get()).toEqual({ revoked_by_identity: ANNA, via: "approval" });
  });
});
