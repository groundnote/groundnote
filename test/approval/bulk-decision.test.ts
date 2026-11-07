import { afterEach, describe, expect, it } from "vitest";
import { csrfToken } from "../../src/auth/csrf.js";
import type { Db } from "../../src/db/connection.js";
import { BULK_DECISION_PATH } from "../../src/decision/bulk.js";
import { accessApp, AUD, body, PUBLIC_URL, type AppFixture } from "../http/fixture.js";
import { postProposal, proposalBody, serviceBearer, storeSources } from "../http/proposal-fixtures.js";

/** Practice test 2, Q9: confirm every rule held for one reason at once, never one with a mandatory exception. */

const ANNA = "anna@example.org";
const READER = "rita@example.org";
const MANUAL = { kind: "manual", quote: "Paletten zählen wir jeden Montag.", link: null };
const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

const neutral = (statement: string, topic: string): Record<string, unknown> => ({
  statement,
  keywords: [topic],
  relations: [{ kind: "product", name: `Thema ${topic}`, ref: null }],
});

async function setup() {
  const f = await accessApp(["acme", "beta"], { config: { approval: { mode: "manual" }, limits: { requests_per_minute: 1000 } } });
  fixtures.push(f);
  storeSources(f);
  const { token } = serviceBearer(f);
  f.person(ANNA, ["acme"], ["read", "decide"]);
  f.person(READER, ["acme"], ["read"]);
  const db: Db = f.stores.scopes.open("acme");
  const jwtOf = (email: string) => f.sign({ email }, { aud: AUD.approval });
  const csrfOf = (email: string) => csrfToken(String(f.env.GROUNDNOTE_SESSION_SECRET), email);
  const propose = async (overrides: Record<string, unknown> = {}): Promise<{ id: string; adoption: string }> => {
    const response = await postProposal(f, token, proposalBody(overrides));
    expect(response.status).toBe(201);
    const created = (await body(response)) as { ref: string; adoption: string };
    return { id: created.ref.replace(/^rule\/(.+)@\d+$/, "$1"), adoption: created.adoption };
  };
  const post = async (fields: [string, string][], options: { email?: string; origin?: string; csrf?: string | null } = {}): Promise<Response> => {
    const email = options.email ?? ANNA;
    const form = new URLSearchParams(fields);
    if (options.csrf !== null) form.append("csrf", options.csrf ?? csrfOf(email));
    return f.app.request(BULK_DECISION_PATH, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": await jwtOf(email), "content-type": "application/x-www-form-urlencoded", origin: options.origin ?? PUBLIC_URL },
      body: form.toString(),
    });
  };
  const status = (id: string): string => (db.prepare("SELECT status FROM current_version WHERE rule_id = ?").get(id) as { status: string }).status;
  const page = async (): Promise<string> => {
    const response = await f.app.request("/approval/exceptions?scope=acme", { headers: { "cf-access-jwt-assertion": await jwtOf(ANNA) } });
    expect(response.status).toBe(200);
    return response.text();
  };
  return { f, db, propose, post, status, page };
}

const fields = (hold: string, rules: string[]): [string, string][] => [["scope", "acme"], ["hold", hold], ...rules.map((r): [string, string] => ["rule", r])];

describe(`POST ${BULK_DECISION_PATH}`, () => {
  it("confirms every rule held for mode manual at once from the form on the exceptions page, one person decision each", async () => {
    const s = await setup();
    const a = await s.propose(neutral("Store black hooks in the dry hall only.", "lager"));
    const b = await s.propose(neutral("Label every hook box with the batch number.", "etikett"));
    expect([a.adoption, b.adoption]).toEqual(["review", "review"]);
    const page = await s.page();
    expect(page).toContain(`<form class="bulk" method="post" action="${BULK_DECISION_PATH}">`);
    expect(page).toContain(`<input type="hidden" name="rule" value="${a.id}@1">`);
    expect(page).toContain(`<input type="hidden" name="rule" value="${b.id}@1">`);
    expect(page).toContain("Confirm both</button>");
    expect(page).toContain('<section aria-labelledby="others">');
    expect(page.indexOf('class="bulk"')).toBeLessThan(page.indexOf('id="auto-today"'));

    const response = await s.post(fields("mode-manual", [`${a.id}@1`, `${b.id}@1`]));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/approval/exceptions?scope=acme");
    expect([s.status(a.id), s.status(b.id)]).toEqual(["confirmed", "confirmed"]);
    const decisions = s.db.prepare("SELECT rule_id, kind, origin, reason FROM decision ORDER BY id").all();
    expect(decisions).toEqual([
      { rule_id: a.id, kind: "confirm", origin: "grant", reason: "bulk:mode-manual" },
      { rule_id: b.id, kind: "confirm", origin: "grant", reason: "bulk:mode-manual" },
    ]);
    expect(await s.page()).not.toContain('class="bulk"');
  });

  it("refuses the whole call with 409 mandatory-exception when one rule has a mandatory exception, and confirms none", async () => {
    const s = await setup();
    const plain = await s.propose(neutral("Store black hooks in the dry hall only.", "lager"));
    const excepted = await s.propose({ ...neutral("Count the pallets every Monday morning.", "paletten"), source: MANUAL });
    const page = await s.page();
    expect(page).toContain(`value="${plain.id}@1"`);
    expect(page).not.toContain(`name="rule" value="${excepted.id}@1"`);

    const response = await s.post(fields("mode-manual", [`${plain.id}@1`, `${excepted.id}@1`]), {});
    expect(response.status).toBe(409);
    const page409 = await response.text();
    expect(page409).toContain("One of them needs its own look");
    expect(page409).toContain(`<a href="/approval/rules/${excepted.id}">Open that rule</a>`);
    expect(page409).toContain('<a href="/approval/exceptions?scope=acme">Back to the exceptions</a>');
    expect(s.db.prepare("SELECT count(*) AS n FROM decision").get()).toEqual({ n: 0 });
    expect([s.status(plain.id), s.status(excepted.id)]).toEqual(["proposed", "proposed"]);
    const json = await s.f.app.request(BULK_DECISION_PATH, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": await s.f.sign({ email: ANNA }, { aud: AUD.approval }), "content-type": "application/json", origin: PUBLIC_URL, csrf: csrfToken(String(s.f.env.GROUNDNOTE_SESSION_SECRET), ANNA) },
      body: JSON.stringify({ scope: "acme", hold: "mode-manual", rules: [`${plain.id}@1`, `${excepted.id}@1`] }),
    });
    expect(json.status).toBe(409);
    expect(await body(json)).toMatchObject({ error: "mandatory-exception", current: `rule/${excepted.id}@1` });
  });

  it("refuses with 409 version-outdated when a rule moved on since the page was built, and confirms none", async () => {
    const s = await setup();
    const a = await s.propose(neutral("Store black hooks in the dry hall only.", "lager"));
    const b = await s.propose(neutral("Label every hook box with the batch number.", "etikett"));
    // A new version of b, as a source refresh writes it: the page still names b@1, classified for mode-manual.
    const columns = (s.db.prepare("PRAGMA table_info(rule_version)").all() as { name: string }[]).map((c) => c.name).filter((c) => c !== "seq");
    const refreshed: Readonly<Record<string, string>> = {
      version: "2",
      changed_at: "'2026-11-05T12:30:00.000Z'",
      changed_by: "'feeder-refresh@jamie-one'",
      reason: "'source-refresh:speaker'",
      speaker: "'Anna Beispiel'",
    };
    const copied = columns.map((c) => refreshed[c] ?? c);
    s.db.prepare(`INSERT INTO rule_version (${columns.join(", ")}) SELECT ${copied.join(", ")} FROM rule_version WHERE rule_id = ? AND version = 1`).run(b.id);

    const json = await s.f.app.request(BULK_DECISION_PATH, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": await s.f.sign({ email: ANNA }, { aud: AUD.approval }), "content-type": "application/json", origin: PUBLIC_URL, csrf: csrfToken(String(s.f.env.GROUNDNOTE_SESSION_SECRET), ANNA) },
      body: JSON.stringify({ scope: "acme", hold: "mode-manual", rules: [`${a.id}@1`, `${b.id}@1`] }),
    });
    expect(json.status).toBe(409);
    expect(await body(json)).toMatchObject({ error: "version-outdated", current: `rule/${b.id}@2` });
    expect(s.status(a.id)).toBe("proposed");
    expect(s.db.prepare("SELECT count(*) AS n FROM decision").get()).toEqual({ n: 0 });
  });

  it("refuses another hold and an unclassified version with 409 hold-mismatch", async () => {
    const s = await setup();
    const a = await s.propose(neutral("Store black hooks in the dry hall only.", "lager"));
    const other = await s.post(fields("daily-limit", [`${a.id}@1`]));
    expect(other.status).toBe(409);
    const mismatch = await other.text();
    expect(mismatch).toContain("hold-mismatch");
    expect(mismatch).toContain("Open the exceptions page again and confirm the group.");
    expect(mismatch).toContain('<a href="/approval/exceptions?scope=acme">Back to the exceptions</a>');
    expect((await s.post(fields("mode-manual", [`${a.id}@2`]))).status).toBe(409);
    expect(s.status(a.id)).toBe("proposed");
  });

  it("answers JSON with the new refs", async () => {
    const s = await setup();
    const a = await s.propose(neutral("Store black hooks in the dry hall only.", "lager"));
    const json = await s.f.app.request(BULK_DECISION_PATH, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": await s.f.sign({ email: ANNA }, { aud: AUD.approval }), "content-type": "application/json", origin: PUBLIC_URL, csrf: csrfToken(String(s.f.env.GROUNDNOTE_SESSION_SECRET), ANNA) },
      body: JSON.stringify({ scope: "acme", hold: "mode-manual", rules: [`${a.id}@1`] }),
    });
    expect(json.status).toBe(200);
    expect(await body(json)).toEqual({ refs: [`rule/${a.id}@2`], status: "confirmed" });
  });

  it("needs the CSRF token, the own origin and the right decide", async () => {
    const s = await setup();
    const a = await s.propose(neutral("Store black hooks in the dry hall only.", "lager"));
    const rules = fields("mode-manual", [`${a.id}@1`]);
    expect((await s.post(rules, { csrf: null })).status).toBe(403);
    expect((await s.post(rules, { origin: "https://evil.example" })).status).toBe(403);
    expect((await s.post(rules, { email: READER })).status).toBe(403);
    expect(s.status(a.id)).toBe("proposed");
  });

  it("validates the body: a known hold, rules of the named scope, each once, at most 200", async () => {
    const s = await setup();
    const a = await s.propose(neutral("Store black hooks in the dry hall only.", "lager"));
    expect((await s.post(fields("payment", [`${a.id}@1`]))).status).toBe(400);
    expect((await s.post([["scope", "beta"], ["hold", "mode-manual"], ["rule", `${a.id}@1`]])).status).toBe(400);
    expect((await s.post(fields("mode-manual", [`${a.id}@1`, `${a.id}@1`]))).status).toBe(400);
    const many = Array.from({ length: 201 }, (_, i) => `acme-${String(i + 1).padStart(4, "0")}@1`);
    expect((await s.post(fields("mode-manual", many))).status).toBe(400);
    expect(s.status(a.id)).toBe("proposed");
  });
});
