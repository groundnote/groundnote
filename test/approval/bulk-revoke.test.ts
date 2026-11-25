import { afterEach, describe, expect, it } from "vitest";
import { csrfToken } from "../../src/auth/csrf.js";
import type { Db } from "../../src/db/connection.js";
import { BULK_REVOKE_PATH } from "../../src/decision/bulk.js";
import { adopt } from "../../src/decision/policy/adopt.js";
import { drawSample } from "../../src/decision/policy/sample.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { sampledSince } from "../../src/trust/sample.js";
import { validConfig } from "../support/config.js";
import { accessApp, AUD, body, PUBLIC_URL, type AppFixture } from "../http/fixture.js";
import { serviceBearer } from "../http/proposal-fixtures.js";
import { insert, jamieSource, NOW, ruleRow, version } from "../support/db.js";
import { tombstone } from "../support/redaction.js";

/** D478: revoke several adoptions without a person from /approval/auto at once, each as its own revoke form does. Invented data only. */

const ANNA = "anna@example.org";
const READER = "rita@example.org";
const AGENT = "memory-agent@example.org";
const ZONE = "Europe/Berlin";
const DAY = 86_400_000;
/** A week before NOW: the adoptions lie in the zone week before NOW, so NOW's draw takes them. */
const ADOPTED_AT = new Date(NOW.getTime() - 7 * DAY);
const AUTO = "/approval/auto?scope=acme&since=2026-10-01";
const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

const idOf = (seq: number): string => `acme-${String(seq).padStart(4, "0")}`;

/** `count` proposals in acme, each adopted by the policy at ADOPTED_AT as version 2. */
function seedAdopted(db: Db, count: number, by: string, validFrom?: string): void {
  insert(db, "source", jamieSource({ link: "https://meet.example.org/m1" }));
  for (let seq = 1; seq <= count; seq++) {
    const id = idOf(seq);
    insert(db, "rule", { ...ruleRow(seq, "acme"), created_by: by });
    insert(db, "rule_version", version({ rule_id: id, statement: `Werbung Nummer ${String(seq)} über Haken & <Ösen>.`, changed_by: by, ...(validFrom === undefined ? {} : { valid_from: validFrom }) }));
    adoptProposed(db, id, 1);
  }
}

/** The policy adopts the proposed `proposed` version of a rule at ADOPTED_AT. */
function adoptProposed(db: Db, id: string, proposed: number): void {
  const classified = insert(db, "classification", {
    rule_id: id,
    version: proposed,
    ruleset: "r1",
    mode: "autonomous",
    classes: "[]",
    exceptions: "[]",
    patterns: "[]",
    detector: "[]",
    sender: "internal",
    sender_basis: "domain",
    model: null,
    outcome: "auto",
    reasons: "[]",
    basis: "mode-autonomous",
    classified_at: ADOPTED_AT.toISOString(),
  });
  db.transaction(() => adopt(db, id, { id: Number(classified.lastInsertRowid), ruleset: "r1", mode: "autonomous" }, { now: ADOPTED_AT, lexical: DEFAULT_OPTIONS, release: undefined }))();
}

async function setup(count = 3, options: { validFrom?: string; limits?: Record<string, number> } = {}) {
  const access = { ...(validConfig().access as Record<string, unknown>), aud_mcp_agent: "aud-mcp-agent", agent_emails: [AGENT] };
  const f = await accessApp(["acme", "beta"], { config: { access, limits: { requests_per_minute: 1000, ...options.limits } } });
  fixtures.push(f);
  const anna = f.person(ANNA, ["acme"], ["read", "decide"]);
  f.person(READER, ["acme"], ["read"]);
  f.person(AGENT, ["acme"], ["read", "decide"]);
  const db: Db = f.stores.scopes.open("acme");
  seedAdopted(db, count, anna.id, options.validFrom);
  const jwtOf = (email: string, aud: string = AUD.approval) => f.sign({ email }, { aud });
  const csrfOf = (email: string) => csrfToken(String(f.env.GROUNDNOTE_SESSION_SECRET), email);
  const post = async (fields: [string, string][], options: { email?: string; origin?: string; csrf?: string | null } = {}): Promise<Response> => {
    const email = options.email ?? ANNA;
    const form = new URLSearchParams(fields);
    if (options.csrf !== null) form.append("csrf", options.csrf ?? csrfOf(email));
    return f.app.request(BULK_REVOKE_PATH, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": await jwtOf(email), "content-type": "application/x-www-form-urlencoded", origin: options.origin ?? PUBLIC_URL },
      body: form.toString(),
    });
  };
  const jsonPost = async (payload: unknown, headers: Record<string, string> = {}): Promise<Response> =>
    f.app.request(BULK_REVOKE_PATH, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": await jwtOf(ANNA), "content-type": "application/json", origin: PUBLIC_URL, csrf: csrfOf(ANNA), ...headers },
      body: JSON.stringify(payload),
    });
  const page = async (path: string = AUTO): Promise<string> => {
    const response = await f.app.request(path, { headers: { "cf-access-jwt-assertion": await jwtOf(ANNA) } });
    expect(response.status).toBe(200);
    return response.text();
  };
  const pick = async (rules: string[], options: { csrf?: string | null; origin?: string; email?: string; more?: [string, string][] } = {}): Promise<Response> => {
    const email = options.email ?? ANNA;
    const form = new URLSearchParams([["scope", "acme"], ["since", "2026-10-01"], ...rules.map((r): [string, string] => ["rule", r]), ...(options.more ?? [])]);
    if (options.csrf !== null) form.append("csrf", options.csrf ?? csrfOf(email));
    return f.app.request("/approval/auto", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": await jwtOf(email), "content-type": "application/x-www-form-urlencoded", origin: options.origin ?? PUBLIC_URL },
      body: form.toString(),
    });
  };
  const picked = async (rules: string[]): Promise<string> => {
    const response = await pick(rules);
    expect(response.status).toBe(200);
    return response.text();
  };
  const status = (id: string): string => (db.prepare("SELECT status FROM current_version WHERE rule_id = ?").get(id) as { status: string }).status;
  const decisions = (): number => (db.prepare("SELECT count(*) AS n FROM decision WHERE origin = 'grant'").get() as { n: number }).n;
  return { f, db, post, jsonPost, page, pick, picked, status, decisions, csrf: csrfOf(ANNA) };
}

const fields = (rules: string[], reason = "Werbung, kein bleibender Wert"): [string, string][] => [["scope", "acme"], ["reason", reason], ...rules.map((r): [string, string] => ["rule", r])];

describe(`POST ${BULK_REVOKE_PATH}`, () => {
  it("revokes three adoptions at once: per rule a revoke decision, a superseded version and the sample verdict wrong, as the single form", async () => {
    const s = await setup();
    expect(drawSample(s.db, { size: 10, zone: ZONE, now: NOW })).toMatchObject({ population: 3, drawn: 3 });
    expect(sampledSince(s.db, new Date(0), new Set()).map((i) => i.verdict)).toEqual(["open", "open", "open"]);
    const rules = [1, 2, 3].map((n) => `${idOf(n)}@2`);

    const response = await s.post(fields(rules, "  Werbung, kein bleibender Wert  "));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/approval/auto?scope=acme&revoked=acme-0003%403");
    expect(s.db.prepare("SELECT rule_id, version, kind, origin, decided_by_identity, reason, new_version FROM decision WHERE origin = 'grant' ORDER BY id").all()).toEqual(
      [1, 2, 3].map((n) => ({ rule_id: idOf(n), version: 2, kind: "revoke", origin: "grant", decided_by_identity: ANNA, reason: "Werbung, kein bleibender Wert", new_version: 3 })),
    );
    expect(s.db.prepare("SELECT rule_id, version, status, valid_until FROM rule_version WHERE version = 3 ORDER BY rule_id").all()).toEqual(
      [1, 2, 3].map((n) => ({ rule_id: idOf(n), version: 3, status: "superseded", valid_until: "2026-11-05" })),
    );
    expect(sampledSince(s.db, new Date(0), new Set()).map((i) => i.verdict)).toEqual(["wrong", "wrong", "wrong"]);
    // The access log names every written version, as the single decision does.
    const logged = s.db.prepare("SELECT outcome, refs FROM search_log WHERE operation = 'decide'").all() as { outcome: number; refs: string }[];
    expect(logged).toHaveLength(1);
    expect(logged[0]?.outcome).toBe(200);
    expect(JSON.parse(logged[0]?.refs ?? "[]")).toEqual([1, 2, 3].map((n) => `rule/${idOf(n)}@3`));

    const after = await s.page(`${AUTO}&revoked=acme-0003%403`);
    expect(after).toMatch(/<div class="done" role="status"><p><strong>You revoked 3 rules on <time [^>]*>[^<]*<\/time>\.<\/strong>/);
    expect(after).not.toContain('type="checkbox"');
    expect(after.match(/data-state="revoked"/g)).toHaveLength(3);
  });

  it("gives the same effect as the single revoke form on a drawn rule", async () => {
    const single = await setup(1);
    drawSample(single.db, { size: 10, zone: ZONE, now: NOW });
    const one = await single.f.app.request(`/v1/rules/${idOf(1)}/decision`, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": await single.f.sign({ email: ANNA }, { aud: AUD.approval }), "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL },
      body: new URLSearchParams({ decision: "revoke", version: "2", valid_until: "2026-11-05", reason: "Werbung", csrf: single.csrf }).toString(),
    });
    expect(one.status).toBe(303);
    const bulk = await setup(1);
    drawSample(bulk.db, { size: 10, zone: ZONE, now: NOW });
    expect((await bulk.post(fields([`${idOf(1)}@2`], "Werbung"))).status).toBe(303);
    const row = (db: Db) => db.prepare("SELECT kind, origin, version, decided_by, decided_by_identity, reason, new_version FROM decision WHERE origin = 'grant'").all();
    const next = (db: Db) => db.prepare("SELECT status, valid_until, reason, changed_by FROM rule_version WHERE version = 3").all();
    expect(row(bulk.db)).toEqual(row(single.db));
    expect(next(bulk.db)).toEqual(next(single.db));
    expect(sampledSince(bulk.db, new Date(0), new Set()).map((i) => i.verdict)).toEqual(sampledSince(single.db, new Date(0), new Set()).map((i) => i.verdict));
  });

  it("refuses 201 rules, a missing or blank reason, a reason over 200 characters, a rule twice and a rule without its version", async () => {
    const s = await setup();
    const rule = [`${idOf(1)}@2`];
    const many = Array.from({ length: 201 }, (_, i) => `${idOf(i + 1)}@2`);
    expect((await s.post(fields(many))).status).toBe(400);
    const missing = await s.jsonPost({ scope: "acme", rules: rule });
    expect(missing.status).toBe(400);
    expect(await body(missing)).toMatchObject({ error: "reason-missing" });
    expect((await s.post(fields(rule, "   "))).status).toBe(400);
    expect((await s.post(fields(rule, "x".repeat(201)))).status).toBe(400);
    expect((await s.post(fields([...rule, ...rule]))).status).toBe(400);
    expect((await s.post(fields([idOf(1)]))).status).toBe(400);
    expect(s.decisions()).toBe(0);
  });

  it("refuses with 409 version-outdated when one rule moved on, and revokes none", async () => {
    const s = await setup();
    const response = await s.post(fields([`${idOf(1)}@2`, `${idOf(2)}@1`, `${idOf(3)}@2`]));
    expect(response.status).toBe(409);
    const refused = await response.text();
    expect(refused).toContain("version-outdated");
    expect(refused).toContain('<a href="/approval/auto?scope=acme">Back to the auto-adopted rules</a>');
    expect(s.decisions()).toBe(0);
    expect([1, 2, 3].map((n) => s.status(idOf(n)))).toEqual(["confirmed", "confirmed", "confirmed"]);
    const json = await s.jsonPost({ scope: "acme", reason: "Werbung", rules: [`${idOf(1)}@2`, `${idOf(2)}@1`] });
    expect(json.status).toBe(409);
    expect(await body(json)).toMatchObject({ error: "version-outdated", current: `rule/${idOf(2)}@2` });
    // An already revoked rule is refused the same way, all or nothing.
    expect((await s.post(fields([`${idOf(3)}@2`]))).status).toBe(303);
    const again = await s.jsonPost({ scope: "acme", reason: "Werbung", rules: [`${idOf(1)}@2`, `${idOf(3)}@2`] });
    expect(again.status).toBe(409);
    expect(await body(again)).toMatchObject({ error: "already-decided" });
    expect(s.status(idOf(1))).toBe("confirmed");
  });

  it("refuses with 409 not-auto-adopted a rule a person reviewed after the adoption, and revokes none", async () => {
    const s = await setup();
    const review = await s.f.app.request(`/v1/rules/${idOf(2)}/decision`, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": await s.f.sign({ email: ANNA }, { aud: AUD.approval }), "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL },
      body: new URLSearchParams({ decision: "review", version: "2", csrf: s.csrf }).toString(),
    });
    expect(review.status).toBe(303);
    const response = await s.post(fields([`${idOf(1)}@2`, `${idOf(2)}@2`]));
    expect(response.status).toBe(409);
    const refused = await response.text();
    expect(refused).toContain("One of them is not an adoption without a person");
    expect(refused).toContain(`<a href="/approval/rules/${idOf(2)}">Open that rule</a>`);
    expect(s.decisions()).toBe(1);
    expect([s.status(idOf(1)), s.status(idOf(2))]).toEqual(["confirmed", "confirmed"]);
    const json = await s.jsonPost({ scope: "acme", reason: "Werbung", rules: [`${idOf(2)}@2`] });
    expect(await body(json)).toMatchObject({ error: "not-auto-adopted", current: `rule/${idOf(2)}@2` });
  });

  it("refuses with 409 not-auto-adopted a rule a person confirmed and an open proposal, and revokes none", async () => {
    const s = await setup(1);
    for (const seq of [2, 3]) {
      insert(s.db, "rule", ruleRow(seq, "acme"));
      insert(s.db, "rule_version", version({ rule_id: idOf(seq), statement: `Offener Vorschlag ${String(seq)} über Kisten.` }));
    }
    const confirm = await s.f.app.request(`/v1/rules/${idOf(2)}/decision`, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": await s.f.sign({ email: ANNA }, { aud: AUD.approval }), "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL },
      body: new URLSearchParams({ decision: "confirm", version: "1", csrf: s.csrf }).toString(),
    });
    expect(confirm.status).toBe(303);
    for (const named of [`${idOf(2)}@2`, `${idOf(3)}@1`]) {
      const refused = await s.jsonPost({ scope: "acme", reason: "Werbung", rules: [`${idOf(1)}@2`, named] });
      expect(refused.status, named).toBe(409);
      expect(await body(refused), named).toMatchObject({ error: "not-auto-adopted", current: `rule/${named}` });
    }
    expect(s.decisions()).toBe(1);
    expect([1, 2, 3].map((n) => s.status(idOf(n)))).toEqual(["confirmed", "confirmed", "proposed"]);
  });

  it("refuses with 409 other-scope a rule of another scope, names it, logs no ref of it, and revokes none", async () => {
    const s = await setup();
    const rules = [`${idOf(1)}@2`, "beta-0001@1"];
    const json = await s.jsonPost({ scope: "acme", reason: "Werbung", rules });
    expect(json.status).toBe(409);
    expect(await body(json)).toEqual({ error: "other-scope", message: "rule/beta-0001@1 does not belong to the scope acme" });
    const form = await s.post(fields(rules));
    expect(form.status).toBe(409);
    const page = await form.text();
    expect(page).toContain("One of them belongs to another scope");
    expect(page).toContain("rule/beta-0001@1 does not belong to the scope acme");
    const logged = s.db.prepare("SELECT outcome, refs FROM search_log WHERE operation = 'decide'").all() as { outcome: number; refs: string }[];
    expect(logged.map((row) => [row.outcome, JSON.parse(row.refs) as string[]])).toEqual([[409, [`rule/${idOf(1)}@2`]], [409, [`rule/${idOf(1)}@2`]]]);
    expect(s.decisions()).toBe(0);
    expect(s.status(idOf(1))).toBe("confirmed");
    // A scope outside the grant is refused before any rule is looked at.
    expect((await s.post([["scope", "beta"], ["reason", "Werbung"], ["rule", "beta-0001@1"]])).status).toBe(403);
  });

  it("takes exactly 200 rules", async () => {
    const s = await setup(200);
    const rules = Array.from({ length: 200 }, (_, i) => `${idOf(i + 1)}@2`);
    const step = await s.picked(rules);
    expect(step).toContain("Revoke 200 rules</button>");
    expect((await s.post(fields(rules))).status).toBe(303);
    expect(s.decisions()).toBe(200);
  });

  it("ends a rule that starts later on its first day, never before it", async () => {
    const s = await setup(1, { validFrom: "2026-12-01" });
    expect((await s.post(fields([`${idOf(1)}@2`]))).status).toBe(303);
    expect(s.db.prepare("SELECT valid_from, valid_until FROM rule_version WHERE version = 3").get()).toEqual({ valid_from: "2026-12-01", valid_until: "2026-12-01" });
  });

  it("refuses with 409 redacted a redacted rule, and revokes none", async () => {
    const s = await setup();
    tombstone(s.db, `rule/${idOf(2)}`);
    const json = await s.jsonPost({ scope: "acme", reason: "Werbung", rules: [`${idOf(1)}@2`, `${idOf(2)}@2`] });
    expect(json.status).toBe(409);
    expect(await body(json)).toMatchObject({ error: "redacted" });
    expect(s.decisions()).toBe(0);
    expect(s.status(idOf(1))).toBe("confirmed");
  });

  it("counts as one request of decisions_per_minute", async () => {
    const s = await setup(3, { limits: { decisions_per_minute: 1 } });
    expect((await s.post(fields([`${idOf(1)}@2`, `${idOf(2)}@2`]))).status).toBe(303);
    expect((await s.post(fields([`${idOf(3)}@2`]))).status).toBe(429);
    expect(s.status(idOf(3))).toBe("confirmed");
  });

  it("stores the reason as written and shows it only escaped", async () => {
    const s = await setup(1);
    expect((await s.post(fields([`${idOf(1)}@2`], `<script>alert(1)</script> & "mehr"`))).status).toBe(303);
    expect(s.db.prepare("SELECT reason FROM decision WHERE origin = 'grant'").get()).toEqual({ reason: `<script>alert(1)</script> & "mehr"` });
    const rulePage = await s.page(`/approval/rules/${idOf(1)}`);
    expect(rulePage).not.toContain("<script>alert(1)");
    expect(rulePage).toContain("&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;mehr&quot;");
  });

  it("needs the CSRF token, the own origin and the right decide; refuses a bearer, an MCP-audience JWT, a service and an agent e-mail", async () => {
    const s = await setup();
    const rules = fields([`${idOf(1)}@2`]);
    const payload = { scope: "acme", reason: "Werbung", rules: [`${idOf(1)}@2`] };
    expect((await s.post(rules, { csrf: null })).status).toBe(403);
    expect((await s.post(rules, { csrf: "falsch" })).status).toBe(403);
    expect((await s.post(rules, { origin: "https://evil.example" })).status).toBe(403);
    expect((await s.post(rules, { email: READER })).status).toBe(403);
    const noCsrf = await s.f.app.request(BULK_REVOKE_PATH, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": await s.f.sign({ email: ANNA }, { aud: AUD.approval }), "content-type": "application/json", origin: PUBLIC_URL },
      body: JSON.stringify(payload),
    });
    expect(noCsrf.status).toBe(403);
    expect(await body(noCsrf)).toEqual({ error: "csrf-failed" });
    expect((await s.jsonPost(payload, { "cf-access-jwt-assertion": await s.f.sign({ email: ANNA }, { aud: AUD.mcp }) })).status).toBe(401);
    const { token } = serviceBearer(s.f);
    const bearer = await s.f.app.request(BULK_REVOKE_PATH, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", origin: PUBLIC_URL },
      body: JSON.stringify(payload),
    });
    expect(bearer.status).toBe(401);
    s.f.service("ci-bot", ["acme"], ["read", "propose"]);
    const service = await s.jsonPost(payload, { "cf-access-jwt-assertion": await s.f.sign({ common_name: "ci-bot" }, { aud: AUD.approval }) });
    expect(service.status).toBe(403);
    expect(await body(service)).toEqual({ error: "channel-not-allowed" });
    const agent = await s.post(rules, { email: AGENT });
    expect(agent.status).toBe(403);
    expect(await agent.text()).toContain("channel-not-allowed");
    expect(s.decisions()).toBe(0);
    expect(s.status(idOf(1))).toBe("confirmed");
  });
});

describe("/approval/auto with the bulk revoke (D478)", () => {
  it("shows a checkbox with a name of its own per standing adoption; the single forms stay", async () => {
    const s = await setup();
    const page = await s.page();
    for (const n of [1, 2, 3]) {
      expect(page).toContain(`<input type="checkbox" name="rule" value="${idOf(n)}@2" form="pick-revoke" aria-labelledby="${idOf(n)}-pick ${idOf(n)}-statement"> <span id="${idOf(n)}-pick">`);
      expect(page).toContain(`<span id="${idOf(n)}-statement"><a href="/approval/rules/${idOf(n)}">Werbung Nummer ${String(n)} `);
      expect(page).toContain(`<form method="post" action="/v1/rules/${idOf(n)}/decision"><input type="hidden" name="decision" value="revoke">`);
    }
    expect(page).toContain(`<form id="pick-revoke" class="bulk" method="post" action="/approval/auto"><input type="hidden" name="scope" value="acme"><input type="hidden" name="since" value="2026-10-01"><input type="hidden" name="csrf" value="${s.csrf}">`);
    expect(page).not.toContain(`action="${BULK_REVOKE_PATH}"`);

    // A sentence above the list says what the boxes are for.
    expect(page.indexOf("Select rules to revoke several with one reason, at most 200 at once")).toBeLessThan(page.indexOf('type="checkbox"'));
  });

  const unescaped = (text: string): string => text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&");

  /**
   * The one POST form of `html` to `action`, as a browser reads it: its hidden fields, its text field, and the ticked
   * boxes that belong to it anywhere on the page; `tick` sets the boxes as a person would.
   */
  function formIn(html: string, action: string, tick?: readonly string[]): { hidden: [string, string][]; fields: [string, string][] } {
    const forms = [...html.matchAll(/<form([^>]*)>([\s\S]*?)<\/form>/g)].filter((m) => m[1]?.includes('method="post"') === true && m[1].includes(`action="${action}"`));
    expect(forms, action).toHaveLength(1);
    const [, attributes = "", inside = ""] = forms[0] ?? [];
    const pairs = (pattern: RegExp): [string, string][] => [...inside.matchAll(pattern)].map((m): [string, string] => [m[1] ?? "", unescaped(m[2] ?? "")]);
    const hidden = pairs(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g);
    const id = /id="([^"]+)"/.exec(attributes)?.[1];
    const boxes = [...html.matchAll(/<input type="checkbox" name="([^"]+)" value="([^"]+)" form="([^"]+)"[^>]*>/g)]
      .filter((m) => m[3] === id && (tick === undefined ? m[0].endsWith(" checked>") : tick.includes(m[2] ?? "")))
      .map((m): [string, string] => [m[1] ?? "", m[2] ?? ""]);
    return { hidden, fields: [...hidden, ...pairs(/<textarea[^>]* name="([^"]+)"[^>]*>([^<]*)<\/textarea>/g), ...boxes] };
  }
  const refsOf = (form: readonly [string, string][]): string[] => form.filter(([name]) => name === "rule").map(([, value]) => value);
  const typed = (form: readonly [string, string][], reason: string): [string, string][] => form.map(([name, value]) => [name, name === "reason" ? reason : value]);
  /** Sends what the page holds, its own CSRF token included, and nothing else. */
  const send = async (s: Awaited<ReturnType<typeof setup>>, action: string, form: readonly [string, string][]): Promise<Response> =>
    s.f.app.request(action, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": await s.f.sign({ email: ANNA }, { aud: AUD.approval }), "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL },
      body: new URLSearchParams(form.map(([name, value]): [string, string] => [name, value])).toString(),
    });
  const answer = async (response: Promise<Response>, status = 200): Promise<string> => {
    const answered = await response;
    expect(answered.status).toBe(status);
    return answered.text();
  };
  const ref = (n: number): string => `${idOf(n)}@2`;

  it("shows in the second step exactly what it sends, as a page of its own without the list", async () => {
    const s = await setup();
    const step = await answer(send(s, "/approval/auto", formIn(await s.page(), "/approval/auto", [ref(1), ref(3)]).fields));
    expect(step).toContain("<title>Revoke 2 rules in acme");
    expect(step).toContain("<h1>Revoke 2 rules in acme</h1>");
    // D1: a box here would look like a selection, but it belongs to another form and changes nothing that is sent.
    expect(step).not.toContain('type="checkbox"');
    expect(step.match(/<form /g)).toHaveLength(1);
    const shown = [...step.matchAll(/<a href="\/approval\/rules\/([^"]+)">/g)].map((m) => `${m[1] ?? ""}@2`);
    const { fields: form } = formIn(step, BULK_REVOKE_PATH);
    expect(refsOf(form)).toEqual(shown);
    expect([...shown].sort()).toEqual([ref(1), ref(3)]);
    expect(step.match(/class="danger"/g)).toHaveLength(1);
    expect((await send(s, BULK_REVOKE_PATH, typed(form, "Werbung"))).status).toBe(303);
    expect([1, 2, 3].map((n) => s.status(idOf(n)))).toEqual(["superseded", "confirmed", "superseded"]);
  });

  it("goes back with the selection and the typed reason, and a deselected rule is not revoked", async () => {
    const s = await setup();
    const reason = `Werbung & "mehr"`;
    const first = formIn(await s.page(), "/approval/auto", [ref(1), ref(2), ref(3)]);
    expect(refsOf(first.hidden)).toEqual([]);
    const step = await answer(send(s, "/approval/auto", first.fields));
    expect(step).toContain('<button class="quiet" type="submit" name="step" value="select" formaction="/approval/auto" formnovalidate>Change the selection</button>');
    const list = await answer(send(s, "/approval/auto", [...typed(formIn(step, BULK_REVOKE_PATH).fields, reason), ["step", "select"]]));
    expect([...refsOf(formIn(list, "/approval/auto").fields)].sort()).toEqual([ref(1), ref(2), ref(3)]);
    const changed = formIn(list, "/approval/auto", [ref(1), ref(3)]);
    // The ticked boxes alone are the selection: a hidden rule beside them would be revoked although deselected.
    expect(refsOf(changed.hidden)).toEqual([]);
    const again = await answer(send(s, "/approval/auto", changed.fields));
    expect(again).toContain("Revoke 2 rules</button>");
    const last = formIn(again, BULK_REVOKE_PATH).fields;
    expect(last).toContainEqual(["reason", reason]);
    expect((await send(s, BULK_REVOKE_PATH, last)).status).toBe(303);
    expect([1, 2, 3].map((n) => s.status(idOf(n)))).toEqual(["superseded", "confirmed", "superseded"]);
    expect(s.db.prepare("SELECT DISTINCT reason FROM decision WHERE origin = 'grant'").all()).toEqual([{ reason }]);
  });

  it("names the left out rules, which stay as they are, and speaks of one rule in the singular", async () => {
    const s = await setup();
    const one = await s.picked([`${idOf(1)}@2`, `${idOf(2)}@1`]);
    expect(one).toContain('<div class="alert left-out" role="note"><p>1 selected rule is left out: ');
    expect(one).toContain("It stays as it is.");
    expect(one.slice(one.indexOf("left-out"), one.indexOf("</div>", one.indexOf("left-out")))).toContain(`<a href="/approval/rules/${idOf(2)}">Werbung Nummer 2 `);
    expect(one).toContain("<h1>Revoke 1 rule in acme</h1>");
    expect(one).toContain("Why revoke it? ");
    expect(one).toContain("Revoke 1 rule</button>");
    expect(refsOf(formIn(one, BULK_REVOKE_PATH).fields)).toEqual([ref(1)]);
    const two = await s.picked([`${idOf(1)}@2`, `${idOf(2)}@1`, `${idOf(9)}@2`]);
    expect(two).toContain("2 selected rules are left out: ");
    expect(two).toContain("They stay as they are.");
    expect(two).toContain(`<li><code>${idOf(9)}</code></li>`);
    const none = await s.picked([`${idOf(2)}@1`]);
    expect(none).toContain("<h1>No rule to revoke in acme</h1>");
    expect(none).not.toContain(`action="${BULK_REVOKE_PATH}"`);
    expect(none).toContain("Change the selection</button>");
    expect((await s.post(fields([`${idOf(1)}@2`]))).status).toBe(303);
    expect(await s.page(`${AUTO}&revoked=${idOf(1)}%403`)).toMatch(/You revoked 1 rule on .*It has its own revocation/);
  });

  it("answers no selection and more than 200 on the list, with the selection kept and what to do", async () => {
    const s = await setup();
    const none = await s.pick([]);
    expect(none.status).toBe(400);
    const noneText = await none.text();
    expect(noneText).toContain("No rule was selected. Select at least one below, then continue.");
    expect(noneText).toContain('type="checkbox"');
    const many = await s.pick(Array.from({ length: 201 }, (_, i) => `${idOf(i + 1)}@2`));
    expect(many.status).toBe(400);
    const manyText = await many.text();
    expect(manyText).toContain("201 rules were selected, at most 200 can be revoked at once. Deselect 1 rule below, then continue.");
    expect(manyText.match(/ checked>/g)).toHaveLength(3);
    expect(s.decisions()).toBe(0);
  });

  it("leads from a refused revoke back to the list and to the second step with selection and reason, and only past the CSRF check", async () => {
    const s = await setup();
    const form = formIn(await s.picked([ref(1), ref(2)]), BULK_REVOKE_PATH).fields;
    // Meanwhile one of them is revoked elsewhere.
    expect((await s.post(fields([ref(2)]))).status).toBe(303);
    const text = await answer(send(s, BULK_REVOKE_PATH, typed(form, "Werbung <b>")), 409);
    expect(text).toContain('<a href="/approval/auto?scope=acme">Back to the auto-adopted rules</a>');
    expect(text).not.toContain("Werbung <b>");
    const again = await answer(send(s, "/approval/auto", formIn(text, "/approval/auto").fields));
    expect(again).toContain("1 selected rule is left out");
    const last = formIn(again, BULK_REVOKE_PATH).fields;
    expect(refsOf(last)).toEqual([ref(1)]);
    expect(last).toContainEqual(["reason", "Werbung <b>"]);
    for (const reason of [" ", "x".repeat(201), "attest: ja", "discard-policy:1"]) {
      const refused = await answer(send(s, BULK_REVOKE_PATH, typed(last, reason)), 400);
      const back = formIn(refused, "/approval/auto").fields;
      expect(refsOf(back), reason).toEqual([ref(1)]);
      expect(back, reason).toContainEqual(["reason", reason]);
      expect(await answer(send(s, "/approval/auto", back)), reason).toContain("Revoke 1 rule</button>");
    }
    expect(s.status(idOf(1))).toBe("confirmed");
    const long = fields([ref(1)], "x".repeat(201));
    const since: [string, string] = ["since", "2026-10-01"];
    for (const response of [await s.post([since, ...long], { origin: "https://evil.example" }), await s.post([since, ...long], { csrf: null }), await s.post([since, ...long, ["csrf", "falsch"]])]) {
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain("Show the selected rules again");
    }
    expect(await answer(s.pick(["falsch"]), 400)).toContain('<a href="/approval/auto?scope=acme">Back to the auto-adopted rules</a>');
  });

  it("shows no way back with the token where the request fails before the CSRF check", async () => {
    const s = await setup();
    const form = new FormData();
    for (const [name, value] of [["since", "2026-10-01"], ...fields([ref(1)])] as [string, string][]) form.append(name, value);
    form.append("csrf", new File(["x"], "x.txt"));
    const response = await s.f.app.request(BULK_REVOKE_PATH, { method: "POST", headers: { "cf-access-jwt-assertion": await s.f.sign({ email: ANNA }, { aud: AUD.approval }), origin: "https://evil.example" }, body: form });
    const text = await answer(Promise.resolve(response), 400);
    expect(text).not.toContain(s.csrf);
    expect(text).not.toContain("Show the selected rules again");
  });

  it("counts a line break of the reason once, as its field does", async () => {
    const s = await setup(1);
    const form = formIn(await s.picked([ref(1)]), BULK_REVOKE_PATH).fields;
    const reason = `${"x".repeat(99)}\r\n${"y".repeat(100)}`;
    expect((await send(s, BULK_REVOKE_PATH, typed(form, `${reason}z`))).status).toBe(400);
    expect((await send(s, BULK_REVOKE_PATH, typed(form, reason))).status).toBe(303);
    expect(s.db.prepare("SELECT reason FROM decision WHERE origin = 'grant'").get()).toEqual({ reason });
  });

  it("offers a rule adopted twice only once", async () => {
    const s = await setup(1);
    // Back to proposed as a source change writes it, and adopted again: two adoptions of one rule stand in the list.
    const columns = (s.db.prepare("PRAGMA table_info(rule_version)").all() as { name: string }[]).map((c) => c.name).filter((c) => c !== "seq");
    const changed: Readonly<Record<string, string>> = { version: "3", status: "'proposed'", changed_at: `'${ADOPTED_AT.toISOString()}'`, changed_by: "'feeder-refresh@jamie-one'", reason: "'source-refresh:review'" };
    s.db.prepare(`INSERT INTO rule_version (${columns.join(", ")}) SELECT ${columns.map((c) => changed[c] ?? c).join(", ")} FROM rule_version WHERE rule_id = ? AND version = 2`).run(idOf(1));
    adoptProposed(s.db, idOf(1), 3);
    const page = await s.page();
    expect(page.match(/data-state="auto"/g)).toHaveLength(2);
    expect(page.match(/type="checkbox" name="rule"/g)).toHaveLength(1);
    expect(page.match(new RegExp(`id="${idOf(1)}-statement"`, "g"))).toHaveLength(1);
    const step = await s.picked([`${idOf(1)}@4`]);
    expect(step).toContain("Revoke 1 rule</button>");
    expect((await s.post(fields([`${idOf(1)}@4`]))).status).toBe(303);
  });

  it("shows the notice only for a bulk revoke this person really made, counted from what is stored", async () => {
    const s = await setup();
    const notice = async (query: string): Promise<boolean> => (await s.page(`${AUTO}&${query}`)).includes('class="done"');
    expect(await notice(`revoked=${idOf(1)}%402`)).toBe(false);
    expect(await notice(`revoked=${idOf(9)}%403`)).toBe(false);
    const jwt = await s.f.sign({ email: ANNA }, { aud: AUD.approval });
    for (const bad of ["3", "200", "<b>9</b>"]) {
      expect((await s.f.app.request(`${AUTO}&revoked=${encodeURIComponent(bad)}`, { headers: { "cf-access-jwt-assertion": jwt } })).status, bad).toBe(400);
    }
    expect((await s.post(fields([`${idOf(1)}@2`, `${idOf(2)}@2`]))).status).toBe(303);
    expect(await s.page(`${AUTO}&revoked=${idOf(2)}%403`)).toContain("You revoked 2 rules on ");
    // Another person's page does not claim it, and an adoption that was not revoked has none.
    const other = await s.f.app.request(`${AUTO}&revoked=${idOf(2)}%403`, { headers: { "cf-access-jwt-assertion": await s.f.sign({ email: READER }, { aud: AUD.approval }) } });
    expect(other.status).toBe(200);
    expect(await other.text()).not.toContain('class="done"');
    expect(await notice(`revoked=${idOf(3)}%402`)).toBe(false);
  });

  it("escapes statements in the second step, refuses a malformed selection, a foreign origin and a missing token", async () => {
    const s = await setup();
    const picked = await s.picked([`${idOf(1)}@2`]);
    expect(picked).toContain("Werbung Nummer 1 über Haken &amp; &lt;Ösen&gt;.");
    expect(picked).not.toContain("<Ösen>");
    const bad = await s.pick(['"><script>x</script>']);
    expect(bad.status).toBe(400);
    expect(await bad.text()).not.toContain("<script>x");
    expect((await s.pick([`${idOf(1)}@2`], { csrf: null })).status).toBe(403);
    expect((await s.pick([`${idOf(1)}@2`], { origin: "https://evil.example" })).status).toBe(403);
    expect((await s.pick([`${idOf(1)}@2`], { email: AGENT })).status).toBe(403);
    const jwt = await s.f.sign({ email: ANNA }, { aud: AUD.approval });
    expect((await s.f.app.request(`${AUTO}&revoke=${idOf(1)}%402`, { headers: { "cf-access-jwt-assertion": jwt } })).status).toBe(400);
  });
});
