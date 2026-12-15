import { afterEach, describe, expect, it } from "vitest";
import { csrfToken } from "../../src/auth/csrf.js";
import type { Db } from "../../src/db/connection.js";
import { draftDiscardPolicy } from "../../src/decision/discard-attest.js";
import { matchHash } from "../../src/decision/policy/discard-match.js";
import { DiscardFilter, type DiscardPolicyState } from "../../src/trust/discard-schemas.js";
import { accessApp, AUD, PUBLIC_URL, type AppFixture } from "../http/fixture.js";
import { insert, jamieSource, NOW } from "../support/db.js";
import { addRule } from "../search/support.js";
import { FALLEN_COUNT_CAP, FALLEN_LAST_PAGE, FALLEN_PAGE, REJECTED_SHOWN, StandingRunEnded } from "../../src/trust/standing-discard.js";
import { ANNA as STANDING_ANNA, attest, fallenMany, file, journal, LINES, openMany, reject, seed } from "../support/standing-discard.js";

// The discard policies on the approval page (approval-modes.md §17, D465): a person with `decide` attests, revokes and
// withdraws with CSRF; a grant without `decide`, a missing token and a foreign origin are refused. The list computes no
// dry run; one draft's page does (#432 R3). Invented names only.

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

async function setup(requestsPerMinute = 1000): Promise<Setup> {
  const f = await accessApp(["acme", "beta"], { config: { limits: { requests_per_minute: requestsPerMinute } } });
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
/** The hash of the empty set the dry run of an empty scope shows. */
const EMPTY = matchHash("acme", []);
/** The opening tags of the standing section's forms (D480, S6). */
const ATTEST_FORM = '<form method="post" action="/approval/discard-policies/standing/attest" class="standing-attest">';
const DRY_RUN_FORM = '<form method="post" action="/approval/discard-policies/standing">';
const revokeForm = (id: number): string => `<form method="post" action="/approval/discard-policies/standing/${String(id)}/revoke">`;

function drafted(db: Db): DiscardPolicyState {
  const outcome = draftDiscardPolicy(db, "acme", FILTER, NOW);
  if (!outcome.ok) throw new Error(outcome.error.code);
  return outcome.policy;
}

describe("/approval/discard-policies (§17, D465)", () => {
  it("shows a draft's dry run on its own page and attests it with CSRF and decide, as the person on the page", async () => {
    const s = await setup();
    const policy = drafted(s.acme);
    const list = await (await s.get("/approval/discard-policies?scope=acme")).text();
    expect(list).not.toContain("It would reject");
    expect(list).toContain(`href="/approval/discard-policies/${String(policy.id)}?scope=acme"`);
    const page = await (await s.get(`/approval/discard-policies/${String(policy.id)}?scope=acme`)).text();
    expect(page).toContain(`It would reject <strong>0</strong> open proposals now (set ${EMPTY.slice(0, 12)}); only these, never a later one.`);
    expect(page).toContain(`<input type="hidden" name="policy_sha256" value="${policy.policy_sha256}">`);
    expect(page).toContain(`<input type="hidden" name="match_sha256" value="${EMPTY}">`);
    expect((await s.get("/approval/discard-policies/77?scope=acme")).status).toBe(404);
    const fields = { scope: "acme", policy_sha256: policy.policy_sha256, dry_run_count: "0", match_sha256: EMPTY };
    expect((await s.post(`/approval/discard-policies/${String(policy.id)}/attest`, fields)).status).toBe(403);
    expect((await s.post(`/approval/discard-policies/${String(policy.id)}/attest`, { ...fields, csrf: csrfOf(s, BEN) }, { email: BEN })).status).toBe(403);
    expect((await s.post(`/approval/discard-policies/${String(policy.id)}/attest`, { ...fields, csrf: csrfOf(s) }, { origin: "https://evil.example.org" })).status).toBe(403);
    expect((await s.post(`/approval/discard-policies/${String(policy.id)}/attest`, { ...fields, dry_run_count: "4", csrf: csrfOf(s) })).status).toBe(409);
    expect((await s.post(`/approval/discard-policies/${String(policy.id)}/attest`, { ...fields, match_sha256: "f".repeat(64), csrf: csrfOf(s) })).status).toBe(409);
    expect(s.acme.prepare("SELECT count(*) FROM discard_policy_attestation").pluck().get()).toBe(0);
    expect((await s.post(`/approval/discard-policies/${String(policy.id)}/attest`, { ...fields, csrf: csrfOf(s) })).status).toBe(303);
    expect(s.acme.prepare("SELECT attested_by_identity, via, dry_run_count FROM discard_policy_attestation").get()).toEqual({ attested_by_identity: ANNA, via: "approval", dry_run_count: 0 });
  });

  it("revokes an attested policy with CSRF and decide only", async () => {
    const s = await setup();
    const policy = drafted(s.acme);
    expect((await s.post(`/approval/discard-policies/${String(policy.id)}/revoke`, { scope: "acme", csrf: csrfOf(s) })).status).toBe(409);
    await s.post(`/approval/discard-policies/${String(policy.id)}/attest`, { scope: "acme", policy_sha256: policy.policy_sha256, dry_run_count: "0", match_sha256: EMPTY, csrf: csrfOf(s) });
    expect((await s.post(`/approval/discard-policies/${String(policy.id)}/revoke`, { scope: "acme", csrf: csrfOf(s, BEN) }, { email: BEN })).status).toBe(403);
    const active = await (await s.get("/approval/discard-policies?scope=acme")).text();
    expect(active).toContain(`<dt>State</dt><dd>Active</dd><dt>Attested by</dt><dd>${ANNA}</dd><dt>Since</dt><dd><time`);
    expect(active).toContain('<dt>Dry run</dt><dd>0</dd><dt>Rejected</dt><dd>0</dd></dl><div class="acts"><form');
    expect((await s.post(`/approval/discard-policies/${String(policy.id)}/revoke`, { scope: "acme", csrf: csrfOf(s) })).status).toBe(303);
    expect(s.acme.prepare("SELECT revoked_by_identity, via FROM discard_policy_revocation").get()).toEqual({ revoked_by_identity: ANNA, via: "approval" });
    const revoked = await (await s.get("/approval/discard-policies?scope=acme")).text();
    expect(revoked).toContain("<dt>State</dt><dd>Revoked <time");
    expect(revoked.slice(0, revoked.indexOf('<section class="standing">'))).not.toContain('<div class="acts">');
  });

  it("withdraws a draft with CSRF and decide only; an attested one stays", async () => {
    const s = await setup();
    const policy = drafted(s.acme);
    const path = `/approval/discard-policies/${String(policy.id)}/withdraw`;
    expect((await s.post(path, { scope: "acme" })).status).toBe(403);
    expect((await s.post(path, { scope: "acme", csrf: csrfOf(s, BEN) }, { email: BEN })).status).toBe(403);
    expect((await s.post(path, { scope: "acme", csrf: csrfOf(s) })).status).toBe(303);
    expect(s.acme.prepare("SELECT withdrawn_by FROM discard_policy_withdrawal").pluck().get()).toMatch(/^person:\d+$/);
    expect(await (await s.get("/approval/discard-policies?scope=acme")).text()).toContain("<dt>State</dt><dd>Withdrawn <time");
    expect((await s.get(`/approval/discard-policies/${String(policy.id)}?scope=acme`)).status).toBe(409);
    const other = drafted(s.acme);
    await s.post(`/approval/discard-policies/${String(other.id)}/attest`, { scope: "acme", policy_sha256: other.policy_sha256, dry_run_count: "0", match_sha256: EMPTY, csrf: csrfOf(s) });
    expect((await s.post(`/approval/discard-policies/${String(other.id)}/withdraw`, { scope: "acme", csrf: csrfOf(s) })).status).toBe(409);
  });

  it("names a policy's rejection on the rule page as the discard policy the person attested, not as their decision (#432 R6)", async () => {
    const s = await setup();
    insert(s.acme, "source", jamieSource());
    const id = addRule(s.acme, { status: "proposed", statement: "Graue Haken bestellen wir nur mit Lieferzeit.", keywords: ["haken"] });
    const policy = drafted(s.acme);
    const at = NOW.toISOString();
    const seq = s.acme.prepare("SELECT max(seq) FROM rule").pluck().get() as number;
    s.acme
      .prepare("INSERT INTO discard_policy_attestation (policy_id, attested_at, attested_by, attested_by_identity, via, policy_sha256, dry_run_count, match_sha256, cutoff_seq) VALUES (?, ?, 'person:1', ?, 'cli', ?, 1, ?, ?)")
      .run(policy.id, at, ANNA, policy.policy_sha256, matchHash("acme", [{ rule_id: id, version: 1 }]), seq);
    s.acme.prepare("INSERT INTO discard_policy_member (policy_id, rule_id, version) VALUES (?, ?, 1)").run(policy.id, id);
    const run = s.acme.prepare("INSERT INTO discard_policy_run (policy_id, started_at, started_by, after_seq) VALUES (?, ?, 'tick', 0)").run(policy.id, at);
    s.acme
      .prepare("INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason, changed_by, changed_at, details, reading) SELECT rule_id, 2, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords, valid_from, NULL, expires_on, supersedes, NULL, 'rejected', ?, 'person:1', ?, details, reading FROM rule_version WHERE rule_id = ? AND version = 1")
      .run(`discard-policy:${String(policy.id)}`, at, id);
    const decision = s.acme
      .prepare("INSERT INTO decision (rule_id, version, kind, origin, decided_by, decided_by_identity, decided_at, reason, new_version) VALUES (?, 1, 'reject', 'grant', 'person:1', ?, ?, ?, 2)")
      .run(id, ANNA, at, `discard-policy:${String(policy.id)}`);
    s.acme.prepare("INSERT INTO discard_policy_rejection (decision_id, run_id, rule_id, version) VALUES (?, ?, ?, 2)").run(Number(decision.lastInsertRowid), Number(run.lastInsertRowid), id);
    const page = await (await s.get(`/approval/rules/${id}`)).text();
    expect(page).toContain(`Discard policy ${String(policy.id)}, attested by ${ANNA}`);
    expect(page).toContain("A discard policy the person attested");
  });

  it("shows the standing section short, with the form that computes the dry run and no dry run, while no standing policy exists (D480, S5, S6)", async () => {
    const s = await setup();
    const page = await (await s.get("/approval/discard-policies?scope=acme")).text();
    const standing = page.slice(page.indexOf("<h2>Standing policies</h2>"));
    expect(standing).toContain('<p class="empty">No standing policy.</p>');
    expect(standing).not.toContain("Fallen originals");
    expect(formsBesidesSignOut(page)).toEqual([DRY_RUN_FORM]);
    expect(standing).toContain('<button class="quiet" type="submit">Standing policy: compute its dry run</button>');
  });

  it("runs the standing dry run only on a POST with CSRF and decide: a GET, no token, another origin or read alone run none (A-9266, A-9288)", async () => {
    const calls: string[] = [];
    const f = await accessApp(["acme"], { wrapStandingDryRun: (real) => (open, path, scope, run) => {
      calls.push(scope);
      return real(open, path, scope, run);
    } });
    fixtures.push(f);
    f.person(ANNA, ["acme"], ["read", "decide"]);
    f.person(BEN, ["acme"], ["read"]);
    const jwt = async (email: string): Promise<string> => f.sign({ email }, { aud: AUD.approval });
    const post = async (email: string, fields: Record<string, string>, origin = PUBLIC_URL): Promise<Response> =>
      f.app.request("/approval/discard-policies/standing", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": await jwt(email), "content-type": "application/x-www-form-urlencoded", origin },
        body: new URLSearchParams(fields).toString(),
      });
    const token = (email: string): string => csrfToken(String(f.env.GROUNDNOTE_SESSION_SECRET), email);
    const list = await (await f.app.request("/approval/discard-policies?scope=acme", { headers: { "cf-access-jwt-assertion": await jwt(BEN) } })).text();
    expect(list).toContain('<p class="empty">No standing policy.</p>');
    expect(list).not.toContain("/approval/discard-policies/standing");
    // The page of the dry run reads the job's state and starts none (A-9288).
    const idle = await f.app.request("/approval/discard-policies/standing?scope=acme", { headers: { "cf-access-jwt-assertion": await jwt(ANNA) } });
    expect(idle.status).toBe(200);
    expect(formsBesidesSignOut(await idle.text())).toEqual([DRY_RUN_FORM]);
    expect((await f.app.request("/approval/discard-policies/standing?scope=acme", { headers: { "cf-access-jwt-assertion": await jwt(BEN) } })).status).toBe(403);
    expect((await post(ANNA, { scope: "acme" })).status).toBe(403);
    expect((await post(ANNA, { scope: "acme", csrf: token(ANNA) }, "https://evil.example.org")).status).toBe(403);
    const refused = await post(BEN, { scope: "acme", csrf: token(BEN) });
    expect(refused.status).toBe(403);
    expect(calls).toEqual([]);
    // The same answer as the page's other decide paths for a grant with read alone.
    const revoke = await f.app.request("/approval/discard-policies/standing/1/revoke", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": await jwt(BEN), "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL },
      body: new URLSearchParams({ scope: "acme", csrf: token(BEN) }).toString(),
    });
    expect(revoke.status).toBe(refused.status);
    expect((await post(ANNA, { scope: "acme", csrf: token(ANNA) })).status).toBe(303);
    expect(calls).toEqual(["acme"]);
  });

  it("lists a standing policy with its days, and the fallen original with the rules rejected behind it, escaped, with its revoke form and no attest form (D480, S5, S6)", async () => {
    const s = await setup();
    const ids = seed(s.acme);
    const marked = file(s.acme, 'Die <b>Kabel</b> & "Lampen" kommen aus dem Lager Ost.', "rule", LINES[2]);
    const policy = attest(s.acme, "duplicate", STANDING_ANNA, new Date(NOW.getTime() - 86_400_000).toISOString());
    for (const duplicate of [ids[1] ?? "", marked]) {
      journal(s.acme, reject(s.acme, duplicate, `discard-policy:standing-${String(policy)}:duplicate`), policy, "duplicate", duplicate, ids[0] ?? null);
    }
    reject(s.acme, ids[0] ?? "", "doch nicht");
    const page = await (await s.get("/approval/discard-policies?scope=acme")).text();
    const standing = page.slice(page.indexOf("<h2>Standing policies</h2>"));
    expect(standing).toContain(`<h3>Standing policy ${String(policy)}</h3>`);
    expect(standing).toContain(`<dt>Attested by</dt><dd>${ANNA}</dd>`);
    expect(standing).toContain("<dt>Rejected</dt><dd>duplicate 2</dd>");
    expect(standing).toContain('<table class="days"><caption>Rejected per day</caption>');
    // The revocation follows the policy's facts, before the day table, as for a set-bound policy.
    expect(standing.indexOf(revokeForm(policy))).toBeGreaterThan(standing.indexOf("<dt>Rejected</dt>"));
    expect(standing.indexOf(revokeForm(policy))).toBeLessThan(standing.indexOf('<table class="days">'));
    expect(standing.match(/<td class="num">/g)).toHaveLength(7);
    expect(standing).toContain('<td class="num">2</td>');
    expect(standing).toContain("<h2>Fallen originals <span class=\"meta\">1</span></h2>");
    expect(standing).toContain(`<a href="/approval/rules/${ids[0] ?? ""}">${LINES[0] ?? ""}</a><p class="meta">Rejected behind it: 2</p>`);
    expect(standing).toContain(`<a href="/approval/rules/${ids[1] ?? ""}">${LINES[1] ?? ""}</a>`);
    expect(standing).toContain(`<a href="/approval/rules/${marked}">Die &lt;b&gt;Kabel&lt;/b&gt; &amp; &quot;Lampen&quot; kommen aus dem Lager Ost.</a>`);
    expect(standing).not.toContain("<b>Kabel</b>");
    expect(formsBesidesSignOut(page)).toEqual([revokeForm(policy)]);
  });

  it("pages the fallen originals by links, refuses a page outside 1 to the cap's last with 400 (P-10771)", async () => {
    const s = await setup();
    seed(s.acme);
    const policy = attest(s.acme, "duplicate");
    const originals = Array.from({ length: FALLEN_PAGE + 1 }, (_, i) => file(s.acme, `Die Schrauben Nr. ${String(i)} kommen aus dem Lager Nord.`, "rule", LINES[0]));
    originals.forEach((original, i) => {
      const duplicate = file(s.acme, `Die Schrauben Nr. ${String(i)} kommen wohl aus dem Lager Nord.`, "rule", LINES[0]);
      journal(s.acme, reject(s.acme, duplicate, `discard-policy:standing-${String(policy)}:duplicate`), policy, "duplicate", duplicate, original);
      reject(s.acme, original, "doch nicht");
    });
    const first = await (await s.get("/approval/discard-policies?scope=acme")).text();
    expect(first).toContain(`<h2>Fallen originals <span class="meta">${String(FALLEN_PAGE + 1)}</span></h2>`);
    expect(first.match(/Rejected behind it: 1</g)).toHaveLength(FALLEN_PAGE);
    expect(first).toContain('<p class="meta pages">Page 1 <a href="/approval/discard-policies?scope=acme&amp;page=2">Next</a></p>');
    const second = await (await s.get("/approval/discard-policies?scope=acme&page=2")).text();
    expect(second.match(/Rejected behind it: 1</g)).toHaveLength(1);
    expect(second).toContain(`<a href="/approval/rules/${originals.at(-1) ?? ""}">`);
    expect(second).toContain('<p class="meta pages">Page 2 <a href="/approval/discard-policies?scope=acme&amp;page=1">Previous</a></p>');
    expect(formsBesidesSignOut(second)).toEqual([revokeForm(policy)]);
    for (const page of ["0", "-1", "x", "1.5", "01", String(FALLEN_LAST_PAGE + 1)]) {
      expect((await s.get(`/approval/discard-policies?scope=acme&page=${page}`)).status).toBe(400);
    }
    expect((await s.get(`/approval/discard-policies?scope=acme&page=${String(FALLEN_LAST_PAGE)}`)).status).toBe(200);
  });

  it("links the rules behind a fallen original beyond the first to its own page, paged and read only (D11)", async () => {
    const s = await setup();
    const ids = seed(s.acme);
    const original = ids[0] ?? "";
    const policy = attest(s.acme, "duplicate");
    const behind = Array.from({ length: FALLEN_PAGE + 1 }, (_, n) => {
      const duplicate = file(s.acme, `Die Schrauben kommen wohl aus dem Lager Nord, Fach ${String(n)}.`, "rule", LINES[0]);
      journal(s.acme, reject(s.acme, duplicate, `discard-policy:standing-${String(policy)}:duplicate`), policy, "duplicate", duplicate, original);
      return duplicate;
    });
    reject(s.acme, original, "doch nicht");
    const href = `/approval/discard-policies/fallen/${original}?scope=acme`;
    const list = await (await s.get("/approval/discard-policies?scope=acme")).text();
    expect(list).toContain(`<li><a href="${href}">${String(FALLEN_PAGE + 1 - REJECTED_SHOWN)} more</a></li>`);
    const first = await s.get(href);
    expect(first.status).toBe(200);
    const page = await first.text();
    expect(page).toContain(`<h1>${LINES[0] ?? ""}</h1><p class="meta">Rejected behind it: ${String(FALLEN_PAGE + 1)}</p><p><a href="/approval/rules/${original}">Original rule</a></p>`);
    expect(page.match(/<li><a href="\/approval\/rules\//g)).toHaveLength(FALLEN_PAGE);
    expect(page).not.toMatch(/<h1>[^<]*<a /);
    expect(page).toContain(`<p class="meta pages">Page 1 <a href="${href}&amp;page=2">Next</a></p>`);
    expect(formsBesidesSignOut(page)).toEqual([]);
    const second = await (await s.get(`${href}&page=2`)).text();
    expect(second).toContain(`<li><a href="/approval/rules/${behind.at(-1) ?? ""}">`);
    expect(second).toContain(`<p class="meta pages">Page 2 <a href="${href}&amp;page=1">Previous</a></p>`);
    for (const path of [`/approval/discard-policies/fallen/${behind[0] ?? ""}?scope=acme`, `/approval/discard-policies/fallen/${ids[1] ?? ""}?scope=acme`, "/approval/discard-policies/fallen/beta-0001?scope=acme"]) {
      expect((await s.get(path)).status).toBe(404);
    }
    for (const path of ["/approval/discard-policies/fallen/x?scope=acme", `${href}&page=0`, `${href}&page=${String(FALLEN_LAST_PAGE + 1)}`, `${href}&other=1`]) {
      expect((await s.get(path)).status).toBe(400);
    }
  });

  it("counts the page of a fallen original against requests_per_minute (review R4)", async () => {
    const s = await setup(2);
    const path = "/approval/discard-policies/fallen/acme-0001?scope=acme";
    expect((await s.get(path)).status).toBe(404);
    expect((await s.get(path)).status).toBe(404);
    expect((await s.get(path)).status).toBe(429);
  });

  it("shows at least 1000 fallen originals at the cap and no page beyond its last (review R1)", async () => {
    const s = await setup();
    fallenMany(s.acme, FALLEN_COUNT_CAP + 1);
    const first = await (await s.get("/approval/discard-policies?scope=acme")).text();
    expect(first).toContain(`<h2>Fallen originals <span class="meta">at least ${String(FALLEN_COUNT_CAP)}</span></h2>`);
    const last = await (await s.get(`/approval/discard-policies?scope=acme&page=${String(FALLEN_LAST_PAGE)}`)).text();
    expect(last).toContain(`<p class="meta pages">Page ${String(FALLEN_LAST_PAGE)} <a href="/approval/discard-policies?scope=acme&amp;page=${String(FALLEN_LAST_PAGE - 1)}">Previous</a></p>`);
  });

  it("aligns the facts of the discard policies only, leaving the exception lists of /approval as they were (D9)", async () => {
    const s = await setup();
    const css = await (await s.get("/approval/style.css")).text();
    expect(css).not.toContain(".list > li > .facts");
    expect(css).toContain(".policies > li > .facts {");
    drafted(s.acme);
    expect(await (await s.get("/approval/discard-policies?scope=acme")).text()).toContain('<ul class="list policies"><li><h2>Policy');
  });
});

describe("/approval/discard-policies: the standing policy's attestation and revocation (D480, S6)", () => {
  const ATTEST = "/approval/discard-policies/standing/attest";

  it("attests with CSRF, decide, the hits and the scope typed again, as the person on the page; refuses each way else", async () => {
    const s = await setup();
    const fields = { scope: "acme", typed_scope: "acme", hits: "duplicate" };
    expect((await s.post(ATTEST, fields)).status).toBe(403);
    expect((await s.post(ATTEST, { ...fields, csrf: csrfOf(s, BEN) }, { email: BEN })).status).toBe(403);
    expect((await s.post(ATTEST, { ...fields, csrf: csrfOf(s) }, { origin: "https://evil.example.org" })).status).toBe(403);
    expect((await s.post(ATTEST, { ...fields, hits: "adopt", csrf: csrfOf(s) })).status).toBe(400);
    const none = await s.post(ATTEST, { scope: "acme", typed_scope: "acme", csrf: csrfOf(s) });
    expect(none.status).toBe(400);
    const noHits = await none.text();
    expect(noHits).toContain("<h1>No hit chosen</h1><p>Go back, choose at least one hit and send the form again.</p>");
    expect(noHits).not.toContain("Request failed");
    const mismatch = await s.post(ATTEST, { ...fields, typed_scope: "beta", csrf: csrfOf(s) });
    expect(mismatch.status).toBe(409);
    expect(await mismatch.text()).toContain("<h1>The typed scope does not match</h1><p>Go back and type the scope exactly as shown.</p>");
    // A forged form naming both volume and volume-any is still refused by the writer (D10, E-083).
    const forged = await s.post(ATTEST, { ...fields, hits: "volume", volume: "volume-any", csrf: csrfOf(s) });
    expect(forged.status).toBe(400);
    expect(await forged.text()).toContain("<h1>volume and volume-any chosen together</h1>");
    expect((await s.post(ATTEST, { ...fields, volume: "any", csrf: csrfOf(s) })).status).toBe(400);
    expect(s.acme.prepare("SELECT count(*) FROM standing_discard_policy").pluck().get()).toBe(0);
    const body = new URLSearchParams([["scope", "acme"], ["typed_scope", " acme "], ["hits", "duplicate"], ["volume", "volume-any"], ["csrf", csrfOf(s)]]);
    const jwt = await s.f.sign({ email: ANNA }, { aud: AUD.approval });
    const attested = await s.f.app.request(ATTEST, { method: "POST", headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL }, body: body.toString() });
    expect(attested.status).toBe(303);
    expect(attested.headers.get("location")).toBe("/approval/discard-policies?scope=acme");
    expect(s.acme.prepare("SELECT hits, volume_anywhere, attested_by_identity, via FROM standing_discard_policy").get()).toEqual({ hits: "duplicate+volume", volume_anywhere: 1, attested_by_identity: ANNA, via: "approval" });
    const again = await s.post(ATTEST, { ...fields, csrf: csrfOf(s) });
    expect(again.status).toBe(409);
    expect(await again.text()).toContain("<h1>A standing policy is already active</h1><p>Revoke it on the discard policies page first. Nothing was changed.</p>");
    const page = await (await s.get("/approval/discard-policies?scope=acme")).text();
    expect(formsBesidesSignOut(page)).toEqual([revokeForm(1)]);
    expect(page).toContain("<dt>Hits</dt><dd>duplicate, volume-any</dd>");
  });

  it("shows per hit what the dry run would reject now beside the attest form, the number of the approval rerun's dry run (Q2)", async () => {
    const s = await setup();
    const ids = seed(s.acme);
    const line = LINES[0] ?? "";
    file(s.acme, line, "rule", line);
    file(s.acme, line, "rule", line);
    const dryRun = (scope = "acme"): Promise<Response> => s.post("/approval/discard-policies/standing", { scope, csrf: csrfOf(s) });
    const page = await finished((path) => s.get(path), await dryRun());
    expect(formsBesidesSignOut(page)).toEqual([ATTEST_FORM]);
    expect(page).toContain(`<p class="meta">Dry run over ${String(ids.length + 2)} open proposals, finished <time datetime="`);
    expect(page).toContain('<label class="check"><input type="checkbox" name="hits" value="duplicate"> duplicate <span class="meta">rejects <strong class="count">2</strong> now</span></label>');
    // D10: volume and volume-any are one choice, so the form cannot send both; only duplicate is a box.
    expect(page).toContain(
      '<fieldset><legend>volume</legend><label class="check"><input type="radio" name="volume" value="none" checked> none</label><label class="check"><input type="radio" name="volume" value="volume"> first exception <span class="meta">rejects <strong class="count">0</strong> now</span></label><label class="check"><input type="radio" name="volume" value="volume-any"> any place <span class="meta">rejects <strong class="count">0</strong> now</span></label></fieldset>',
    );
    expect(page.match(/<input type="checkbox"/g)).toHaveLength(1);
    expect(page.match(/<input type="radio" name="volume"/g)).toHaveLength(3);
    expect(page).toContain('<label for="typed-scope">Type acme to confirm</label><input type="text" id="typed-scope" name="typed_scope" autocomplete="off" spellcheck="false" required>');
    expect(page).toContain('<button type="submit">Attest standing policy for acme</button>');
    // The dry run stores nothing; a second start attaches to the finished count, which reads the same.
    expect(await finished((path) => s.get(path), await dryRun())).toContain('rejects <strong class="count">2</strong> now');
    expect(s.acme.prepare("SELECT count(*) FROM decision").pluck().get()).toBe(0);
    attest(s.acme, "duplicate");
    const active = await dryRun();
    expect(active.status).toBe(409);
    expect(await active.text()).toContain("<h1>A standing policy is already active</h1>");
    expect((await dryRun("beta")).status).toBe(403);
  });

  // Up to 0.5.1 the POST waited for the whole run: about 69 s at 2230 open proposals in production, past the tunnel's 100 s
  // at more, and each click started another run (D498). The run below never ends by itself: a route that waited for it
  // would never answer, and the test would time out.
  it("answers the POST at once with 303, runs one dry run per scope however often it is started, and shows its state (D498)", async () => {
    const calls: string[] = [];
    let finish: (count: { hits: { duplicate: number }; examined: number; capped: boolean }) => void = () => undefined;
    const f = await accessApp(["acme"], { wrapStandingDryRun: () => (_open, _path, scope) => {
      calls.push(scope);
      return new Promise((resolve) => {
        finish = resolve;
      });
    } });
    fixtures.push(f);
    f.person(ANNA, ["acme"], ["read", "decide"]);
    f.person(BEN, ["acme"], ["read", "decide"]);
    const jwt = async (email: string): Promise<string> => f.sign({ email }, { aud: AUD.approval });
    const token = (email: string): string => csrfToken(String(f.env.GROUNDNOTE_SESSION_SECRET), email);
    const post = async (email: string): Promise<Response> =>
      f.app.request("/approval/discard-policies/standing", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": await jwt(email), "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL },
        body: new URLSearchParams({ scope: "acme", csrf: token(email) }).toString(),
      });
    const get = async (): Promise<string> => (await f.app.request("/approval/discard-policies/standing?scope=acme", { headers: { "cf-access-jwt-assertion": await jwt(ANNA) } })).text();
    const first = await post(ANNA);
    expect(first.status).toBe(303);
    expect(first.headers.get("location")).toBe("/approval/discard-policies/standing?scope=acme");
    // A second click, also by another person who decides in the scope, attaches to the running run.
    expect((await post(ANNA)).status).toBe(303);
    expect((await post(BEN)).status).toBe(303);
    expect(calls).toEqual(["acme"]);
    const running = await get();
    expect(running).toContain('<meta http-equiv="refresh" content="5">');
    expect(running).toContain('<div class="notice" role="status"><p><strong>Dry run running: 0 open proposals read</strong></p><p class="meta">Started <time datetime="');
    expect(running).toContain('<a href="/approval/discard-policies/standing?scope=acme&amp;refresh=0">Stop reloading</a>');
    expect(formsBesidesSignOut(running)).toEqual([]);
    // WCAG 2.2.1: the same state without the reload, and a link to read it again by hand.
    const still = await (await f.app.request("/approval/discard-policies/standing?scope=acme&refresh=0", { headers: { "cf-access-jwt-assertion": await jwt(ANNA) } })).text();
    expect(still).not.toContain('http-equiv="refresh"');
    expect(still).toContain('<div class="notice" role="status"><p><strong>Dry run running: 0 open proposals read</strong></p>');
    expect(still).toContain('<a href="/approval/discard-policies/standing?scope=acme&amp;refresh=0">Reload</a>');
    expect((await f.app.request("/approval/discard-policies/standing?scope=acme&refresh=1", { headers: { "cf-access-jwt-assertion": await jwt(ANNA) } })).status).toBe(400);
    finish({ hits: { duplicate: 3 }, examined: 12, capped: false });
    await new Promise((resolve) => setImmediate(resolve));
    const done = await get();
    expect(done).not.toContain('http-equiv="refresh"');
    expect(done).toContain('<p class="meta">Dry run over 12 open proposals, finished <time datetime="');
    expect(done).toContain('duplicate <span class="meta">rejects <strong class="count">3</strong> now</span>');
    expect(formsBesidesSignOut(done)).toEqual([ATTEST_FORM]);
    expect(calls).toEqual(["acme"]);
    // The attestation drops the count: after a revocation the page offers a new run, not the old number.
    const attested = await f.app.request("/approval/discard-policies/standing/attest", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": await jwt(ANNA), "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL },
      body: new URLSearchParams({ scope: "acme", csrf: token(ANNA), typed_scope: "acme", hits: "duplicate", volume: "none" }).toString(),
    });
    expect(attested.status).toBe(303);
    const db = f.stores.scopes.open("acme");
    expect((await post(ANNA)).status).toBe(409);
    expect((await f.app.request("/approval/discard-policies/standing?scope=acme", { headers: { "cf-access-jwt-assertion": await jwt(ANNA) } })).status).toBe(409);
    const policy = db.prepare("SELECT id FROM standing_discard_policy").pluck().get() as number;
    const revoked = await f.app.request(`/approval/discard-policies/standing/${String(policy)}/revoke`, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": await jwt(ANNA), "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL },
      body: new URLSearchParams({ scope: "acme", csrf: token(ANNA) }).toString(),
    });
    expect(revoked.status).toBe(303);
    expect(formsBesidesSignOut(await get())).toEqual([DRY_RUN_FORM]);
    expect(calls).toEqual(["acme"]);
  });

  it("names a failed dry run by its code with the next step, never the error, and offers a new run (#577 D1, D2, S1)", async () => {
    let fail: Error = new TypeError("anna@example.org broke it");
    const f = await accessApp(["acme"], { wrapStandingDryRun: () => () => Promise.reject(fail) });
    fixtures.push(f);
    f.person(ANNA, ["acme"], ["read", "decide"]);
    const jwt = await f.sign({ email: ANNA }, { aud: AUD.approval });
    const run = async (): Promise<string> => {
      const started = await f.app.request("/approval/discard-policies/standing", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL },
        body: new URLSearchParams({ scope: "acme", csrf: csrfToken(String(f.env.GROUNDNOTE_SESSION_SECRET), ANNA) }).toString(),
      });
      return finished(async (path) => f.app.request(path, { headers: { "cf-access-jwt-assertion": jwt } }), started);
    };
    const internal = await run();
    expect(internal).toMatch(/<p class="alert" role="alert">Dry run failed <time datetime="[^"]+">[^<]+<\/time>\. The dry run stopped on an error\. Compute it again\.<\/p>/);
    expect(internal).not.toContain("TypeError");
    expect(internal).not.toContain("anna@example.org broke it");
    expect(formsBesidesSignOut(internal)).toEqual([DRY_RUN_FORM]);
    fail = new StandingRunEnded("scope-closed");
    expect(await run()).toContain("The scope was closed during the run. Compute its dry run again.</p>");
  });

  it("stops the dry run at the cap and shows each count as „at least“ (Q2, as #432 R3)", async () => {
    const f = await accessApp(["acme"], { standingCountMax: 200 });
    fixtures.push(f);
    f.person(ANNA, ["acme"], ["read", "decide"]);
    const db = f.stores.scopes.open("acme");
    const line = LINES[0] ?? "";
    seed(db);
    file(db, line, "rule", line);
    openMany(db, 400);
    expect(db.prepare("SELECT count(*) FROM open_proposal").pluck().get()).toBe(406);
    const get = async (path: string): Promise<Response> => f.app.request(path, { headers: { "cf-access-jwt-assertion": await f.sign({ email: ANNA }, { aud: AUD.approval }) } });
    const page = await finished(
      get,
      await f.app.request("/approval/discard-policies/standing", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": await f.sign({ email: ANNA }, { aud: AUD.approval }), "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL },
        body: new URLSearchParams({ scope: "acme", csrf: csrfToken(String(f.env.GROUNDNOTE_SESSION_SECRET), ANNA) }).toString(),
      }),
    );
    // One page of 200 read of 406 open proposals: the cap stopped the read, the rest stays unread.
    expect(page).toContain('<p class="meta">Dry run over first 200 open proposals, finished <time');
    // The extraction's yield is the template (seq 6) and its copies: from the 31st of them (seq 36) the yield up to the
    // proposal is over the bound, so 165 of the first 200 count under `volume` (P-10643); the duplicate's original carries
    // `volume` itself and is no fit original.
    expect(page).toContain('duplicate <span class="meta">rejects at least <strong class="count">0</strong> now</span>');
    expect(page).toContain('first exception <span class="meta">rejects at least <strong class="count">165</strong> now</span>');
    expect(page).toContain('any place <span class="meta">rejects at least <strong class="count">165</strong> now</span>');
  });

  it("revokes with CSRF and decide only; a revoked policy shows the form to the attestation again", async () => {
    const s = await setup();
    const policy = attest(s.acme, "duplicate");
    const path = `/approval/discard-policies/standing/${String(policy)}/revoke`;
    expect((await s.post(path, { scope: "acme" })).status).toBe(403);
    expect((await s.post(path, { scope: "acme", csrf: csrfOf(s, BEN) }, { email: BEN })).status).toBe(403);
    expect((await s.post("/approval/discard-policies/standing/77/revoke", { scope: "acme", csrf: csrfOf(s) })).status).toBe(404);
    expect((await s.post("/approval/discard-policies/standing/x/revoke", { scope: "acme", csrf: csrfOf(s) })).status).toBe(400);
    expect((await s.post(path, { scope: "acme", csrf: csrfOf(s) })).status).toBe(303);
    expect(s.acme.prepare("SELECT revoked_by_identity, via FROM standing_discard_revocation").get()).toEqual({ revoked_by_identity: ANNA, via: "approval" });
    const twice = await s.post(path, { scope: "acme", csrf: csrfOf(s) });
    expect(twice.status).toBe(409);
    expect(await twice.text()).toContain("<h1>Already revoked</h1><p>This policy was revoked before. Nothing was changed.</p>");
    const list = await (await s.get("/approval/discard-policies?scope=acme")).text();
    expect(formsBesidesSignOut(list)).toEqual([DRY_RUN_FORM]);
  });

  it("counts the standing writes against decisions_per_minute", async () => {
    const f = await accessApp(["acme"], { config: { limits: { decisions_per_minute: 2 } } });
    fixtures.push(f);
    f.person(ANNA, ["acme"], ["read", "decide"]);
    const post = async (path: string): Promise<number> => {
      const headers = { "cf-access-jwt-assertion": await f.sign({ email: ANNA }, { aud: AUD.approval }), "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL };
      const body = new URLSearchParams({ scope: "acme", csrf: csrfToken(String(f.env.GROUNDNOTE_SESSION_SECRET), ANNA) }).toString();
      return (await f.app.request(path, { method: "POST", headers, body })).status;
    };
    expect(await post("/approval/discard-policies/standing/77/revoke")).toBe(404);
    expect(await post(ATTEST)).toBe(400);
    expect(await post("/approval/discard-policies/standing/77/revoke")).toBe(429);
  });
});

/**
 * The page a started dry run leads to, once its job finished (D498): the POST answers 303 at once, the page reloads while
 * the job runs; here it is read again until it no longer asks to.
 */
async function finished(get: (path: string) => Promise<Response>, started: Response): Promise<string> {
  expect(started.status).toBe(303);
  const location = started.headers.get("location") ?? "";
  expect(location).toBe("/approval/discard-policies/standing?scope=acme");
  for (let i = 0; i < 500; i++) {
    const page = await (await get(location)).text();
    if (!page.includes('<meta http-equiv="refresh"')) return page;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the standing dry run did not finish");
}

/** Every form of a page but the layout's sign-out: without a set-bound policy only the standing section's attest or revoke form (S6). */
function formsBesidesSignOut(page: string): string[] {
  return (page.match(/<form\b[^>]*>/g) ?? []).filter((form) => !form.includes('action="/approval/logout"'));
}
