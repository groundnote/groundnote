import { afterEach, describe, expect, it } from "vitest";
import { PAGE_CSP } from "../../src/approval/routes.js";
import { csrfToken } from "../../src/auth/csrf.js";
import { accessApp, AUD, CHALLENGE, devApp, devEnv, PUBLIC_URL, type AppFixture } from "../http/fixture.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { MAIL_QUOTE, postProposal, proposalBody, serviceBearer, storeSources } from "../http/proposal-fixtures.js";
import { jamieRequest, mailRequest } from "../domain/sources-fixtures.js";
import { NOW } from "../support/db.js";
import { callTool, mcpClient } from "../e2e/stack.js";

const ANNA = "anna@example.org";
const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

interface Setup {
  f: AppFixture;
  token: string;
  csrf: string;
  get(path: string, headers?: Record<string, string>): Promise<Response>;
  form(path: string, fields: Record<string, string>, headers?: Record<string, string>): Promise<Response>;
  propose(overrides?: Record<string, unknown>): Promise<string>;
}

async function setup(): Promise<Setup> {
  const f = await accessApp();
  fixtures.push(f);
  storeSources(f);
  const { token } = serviceBearer(f);
  f.person(ANNA, ["acme"], ["read", "decide"]);
  const jwt = await f.sign({ email: ANNA }, { aud: AUD.approval });
  const csrf = csrfToken(String(f.env.GROUNDNOTE_SESSION_SECRET), ANNA);
  return {
    f,
    token,
    csrf,
    get: async (path, headers = {}) => f.app.request(path, { headers: { "cf-access-jwt-assertion": jwt, ...headers } }),
    form: async (path, fields, headers = {}) =>
      f.app.request(path, {
        method: "POST",
        headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL, ...headers },
        body: new URLSearchParams(fields).toString(),
      }),
    propose: async (overrides = {}) => {
      const response = await postProposal(f, token, proposalBody(overrides));
      expect(response.status).toBe(201);
      const { ref } = (await response.json()) as { ref: string };
      return ref.replace(/^rule\/(.+)@\d+$/, "$1");
    },
  };
}

const decide = (s: Setup, id: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
  s.form(`/v1/rules/${id}/decision`, { version: "1", csrf: s.csrf, ...fields }, headers);

function expectSecurePage(response: Response): void {
  expect(response.headers.get("content-type")).toMatch(/^text\/html/);
  expect(response.headers.get("content-security-policy")).toBe(PAGE_CSP);
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("referrer-policy")).toBe("same-origin");
  expect(response.headers.get("cache-control")).toBe("no-store");
}

describe("approval pages", () => {
  it("escapes statements and quotes from sources on every page", async () => {
    const s = await setup();
    const id = await s.propose({
      statement: "Never <script>alert(1)</script> ship on Fridays",
      source: { kind: "manual", quote: `<img src=x onerror="alert(2)"> and </blockquote><script>q()</script>`, link: null },
    });
    for (const path of ["/approval", `/approval/rules/${id}`]) {
      const response = await s.get(path);
      expect(response.status).toBe(200);
      expectSecurePage(response);
      const page = await response.text();
      expect(page).not.toMatch(/<script/i);
      expect(page).not.toContain("<img");
      expect(page).toContain("Never &lt;script&gt;alert(1)&lt;/script&gt; ship on Fridays");
    }
    const page = await (await s.get(`/approval/rules/${id}`)).text();
    expect(page).toContain("&lt;img src=x onerror=&quot;alert(2)&quot;&gt; and &lt;/blockquote&gt;&lt;script&gt;q()&lt;/script&gt;");
  });

  it("shows the id a relation carries beside its name, escaped: a reader gets it once the statement is confirmed", async () => {
    const s = await setup();
    const id = await s.propose({ relations: [{ kind: "customer", name: "Nord", ref: "K-4711 <b>" }, { kind: "customer", name: "Süd", ref: null }] });
    expect(await (await s.get(`/approval/rules/${id}`)).text()).toContain("<dt>About</dt><dd>customer: Nord (K-4711 &lt;b&gt;), customer: Süd</dd>");
  });

  it("shows the quote with its minute link, the excerpt and forms carrying version and CSRF token", async () => {
    const s = await setup();
    const id = await s.propose();
    const page = await (await s.get(`/approval/rules/${id}`)).text();
    expect(page).toContain("bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen");
    expect(page).toContain(`<a href="https://jamie.example/m-42" rel="noopener noreferrer">Open the recording</a>. The quote is at 2:00.`);
    expect(page).toContain("Proposed through the service API by a service token.");
    expect(page).toMatch(/<dt>Filed by grant<\/dt><dd>service:\d+<\/dd>/);
    expect(page.match(new RegExp(`name="csrf" value="${s.csrf}"`, "g"))).toHaveLength(2);
    expect(page).toContain(`action="/v1/rules/${id}/decision"`);
    expect(page).toContain(`name="version" value="1"`);
    expect(page).not.toContain(`name="change.quote"`);
    expect(page).toContain("Proposed rule, based on what Bob said in “Weekly” on");
    expect(page).not.toContain("Bob said this");
    expect(page).toContain(`<blockquote lang="">`);
    expect(page).toContain("<mark>Bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen</mark>.");
    expect(page).toContain("Takes effect: <strong>");
  });

  it("shortens a long mail to 2,000 characters", async () => {
    const s = await setup();
    const source = { kind: "mail", id: "mail:<long@example.org>", title: "Long mail", occurred_at: "2026-03-12T09:00:00Z", sender: null, thread: null, link: "https://mail.example/long" };
    const raw = mailRequest({ source, text: `${MAIL_QUOTE}. ${"x ".repeat(5000)}` });
    const stored = storeSource(s.f.stores.scopes.open("acme"), SourceRequest.parse(raw), { feeder: "service:0", now: NOW });
    expect(stored.ok).toBe(true);
    const id = await s.propose({ source: { kind: "mail", id: "mail:<long@example.org>", quote: MAIL_QUOTE, link: null } });
    const page = await (await s.get(`/approval/rules/${id}`)).text();
    expect(page).toContain("Shortened to the first 2,000 characters.");
    expect(page).toContain(`<a href="https://mail.example/long" rel="noopener noreferrer">Open the mail</a> for the rest.`);
    expect(page).not.toContain("x ".repeat(1100));
  });

  it("marks a quote the server read back from a spaced run of hidden characters, whose whitespace differs from the mail", async () => {
    const s = await setup();
    const x = String.fromCodePoint(0x34f);
    const source = { kind: "mail", id: "mail:<preheader@example.org>", title: "Rechnung", occurred_at: "2026-03-12T09:00:00Z", sender: null, thread: null, link: null };
    const preheader = `Ihre Rechnung ist da ${`${x}  `.repeat(4)}Die Rechnung geht bis Freitag raus.`;
    const stored = storeSource(s.f.stores.scopes.open("acme"), SourceRequest.parse(mailRequest({ source, text: preheader })), { feeder: "service:0", now: NOW });
    expect(stored.ok).toBe(true);
    const quote = `Ihre Rechnung ist da ${x} ${x} ${x} ${x} Die Rechnung geht bis Freitag`;
    const id = await s.propose({ source: { kind: "mail", id: "mail:<preheader@example.org>", quote, link: null } });
    const page = await (await s.get(`/approval/rules/${id}`)).text();
    expect(page).toContain(`<mark>Ihre Rechnung ist da ${`${x}  `.repeat(4)}Die Rechnung geht bis Freitag</mark> raus.`);
  });

  it.each([
    ["a soft hyphen", "Die Rech­nung geht bis Freitag an den Einkauf", " raus."],
    ["a zero-width space after a word", "Die Preisliste geht bis​ Freitag an den Einkauf", "."],
    ["a euro sign after a number", "Wir zahlen 500€ bis Freitag an den Einkauf", "."],
    ["a symbol after a letter", "Das Team schreibt den Dienst in C++ bis Ende", " Mai."],
    ["an apostrophe", "Das geht’s bis Freitag an den Einkauf", ", sagt sie."],
    ["a mail address", "Die Preisliste geht bis Freitag an einkauf@example.org", " raus."],
  ])("marks a quote in a mail whose word carries %s", async (_, quote, rest) => {
    const s = await setup();
    const source = { kind: "mail", id: "mail:<glued@example.org>", title: "Preise", occurred_at: "2026-03-12T09:00:00Z", sender: null, thread: null, link: null };
    const stored = storeSource(s.f.stores.scopes.open("acme"), SourceRequest.parse(mailRequest({ source, text: `${quote}${rest}` })), { feeder: "service:0", now: NOW });
    expect(stored.ok).toBe(true);
    const id = await s.propose({ source: { kind: "mail", id: "mail:<glued@example.org>", quote, link: null } });
    const page = await (await s.get(`/approval/rules/${id}`)).text();
    expect(page).toContain(`<mark>${quote}</mark>${rest}`);
  });

  it("outlines a meeting segment the quote only starts in, and marks none", async () => {
    const s = await setup();
    const segments = [
      { start_s: 0, speaker: "Anna", text: "Guten Morgen." },
      { start_s: 118, speaker: "Bob", text: "Bei den schwarzen Haken müssen wir" },
      { start_s: 121, speaker: "Bob", text: "immer erst die Lieferzeit abfragen." },
    ];
    const raw = jamieRequest({ source: { kind: "jamie", id: "jamie:m-43", title: "Weekly", occurred_at: "2026-03-12T09:00:00Z", sender: null, link: null }, segments });
    expect(storeSource(s.f.stores.scopes.open("acme"), SourceRequest.parse(raw), { feeder: "service:0", now: NOW }).ok).toBe(true);
    const quote = "Bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen";
    const id = await s.propose({ source: { kind: "jamie", id: "jamie:m-43", quote, timestamp_s: 118, link: null } });
    const page = await (await s.get(`/approval/rules/${id}`)).text();
    expect(page).toContain(`<p class="quoted"><span class="at">1:58</span><strong>Bob:</strong> Bei den schwarzen Haken müssen wir</p>`);
    expect(page).not.toContain("<mark>");
  });

  it("marks, not outlines, a meeting quote written in another case and punctuation", async () => {
    const s = await setup();
    const quote = "BEI DEN SCHWARZEN HAKEN, müssen wir immer erst die Lieferzeit abfragen!";
    const id = await s.propose({ source: { kind: "jamie", id: "jamie:m-42", quote, timestamp_s: 120, link: null } });
    const page = await (await s.get(`/approval/rules/${id}`)).text();
    expect(page).toContain("<mark>Bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen</mark>.");
    expect(page).not.toContain(`<p class="quoted">`);
  });

  it("takes the source link and the speaker from the stored source, not from the proposal", async () => {
    const s = await setup();
    const id = await s.propose({
      speaker: "Mallory",
      source: { kind: "jamie", id: "jamie:m-42", quote: "bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen", timestamp_s: 120, link: "https://evil.example/fake" },
    });
    const page = await (await s.get(`/approval/rules/${id}`)).text();
    expect(page).not.toContain("evil.example");
    expect(page).toContain("based on what Bob (proposer says: Mallory) said in “Weekly”");
  });

  it("serves the stylesheet without credentials", async () => {
    const s = await setup();
    const response = await s.f.app.request("/approval/style.css");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(await response.text()).toContain("prefers-color-scheme: dark");
  });

  it("confirms through the form with comma-separated keywords and redirects back", async () => {
    const s = await setup();
    const id = await s.propose();
    const response = await decide(s, id, { decision: "confirm", "change.keywords": "haken, lieferzeit ,schwarz", "change.valid_from": "2026-03-12" });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`/approval/rules/${id}?done=confirm`);
    const row = s.f.stores.scopes.open("acme").prepare("SELECT keywords, status FROM current_version WHERE rule_id = ?").get(id);
    expect(row).toEqual({ keywords: '["haken","lieferzeit","schwarz"]', status: "confirmed" });
    const page = await (await s.get(`/approval/rules/${id}?done=confirm`)).text();
    expect(page).toContain(`<div class="done" role="status"><p><strong>Confirmed. This rule applies from`);
    expect(page).toContain("No other proposals are waiting.");
    expect(page).toContain("Mark as still valid");
    expect(page).toContain("Revoke rule");
    expect(await (await s.get(`/approval/rules/${id}?done=reject`)).text()).not.toContain(`class="done"`);
    expect((await s.get(`/approval/rules/${id}?done=%3Cscript%3E`)).status).toBe(400);
  });

  it("lists a confirmed similar rule as a possible duplicate, but not the rule being replaced", async () => {
    const s = await setup();
    const old = await s.propose();
    expect((await decide(s, old, { decision: "confirm" })).status).toBe(303);
    const similar = await s.propose({ statement: "Check the delivery time of black hooks with the supplier first." });
    expect((await decide(s, similar, { decision: "confirm" })).status).toBe(303);
    const next = await s.propose({ statement: "Ask for the delivery time and the colour code of black hooks.", supersedes: old });
    const page = await (await s.get(`/approval/rules/${next}`)).text();
    const block = page.slice(page.indexOf(`id="duplicates"`), page.indexOf("</section>", page.indexOf(`id="duplicates"`)));
    expect(block).toContain(`href="/approval/rules/${similar}"`);
    expect(block).toContain("Confirmed");
    expect(block).not.toContain(`href="/approval/rules/${old}"`);
    expect(page).toContain(`<li><a href="#duplicates">1 possible duplicate</a></li>`);
  });

  it("says to decide an open predecessor first, and leaves no way to confirm before that", async () => {
    const s = await setup();
    const old = await s.propose();
    const next = await s.propose({ statement: "Ask for the delivery time and the colour code of black hooks.", supersedes: old });
    const page = await (await s.get(`/approval/rules/${next}`)).text();
    expect(page).toContain("which is still open. Decide that one first.");
    expect(page).not.toContain(`Confirm and replace ${old}`);
    expect((await decide(s, next, { decision: "confirm" })).status).toBe(409);
    expect((await decide(s, old, { decision: "confirm" })).status).toBe(303);
    expect((await (await s.get(`/approval/rules/${next}`)).text())).toContain(`Confirm and replace ${old}`);
    expect((await decide(s, next, { decision: "confirm" })).status).toBe(303);
  });

  it("offers to confirm without replacing once the predecessor was rejected", async () => {
    const s = await setup();
    const old = await s.propose();
    const next = await s.propose({ statement: "Ask for the delivery time and the colour code of black hooks.", supersedes: old });
    expect((await decide(s, old, { decision: "reject", reason: "wrong" })).status).toBe(303);
    const page = await (await s.get(`/approval/rules/${next}`)).text();
    expect(page).toContain("Confirm without replacing");
    expect(page).toContain('name="change.supersedes" value="none"');
    expect((await decide(s, next, { decision: "confirm", "change.supersedes": "none" })).status).toBe(303);
    expect(s.f.stores.scopes.open("acme").prepare("SELECT status, supersedes FROM current_version WHERE rule_id = ?").get(next)).toEqual({ status: "confirmed", supersedes: null });
  });

  it("shows an expiry on the page and says when it passed", async () => {
    const s = await setup();
    const future = await s.propose({ expires_on: "2099-01-31" });
    expect(await (await s.get(`/approval/rules/${future}`)).text()).toContain("<dt>Expires</dt>");
    const past = await s.propose({ valid_from: "2026-01-01", expires_on: "2026-02-01" });
    expect((await decide(s, past, { decision: "confirm" })).status).toBe(303);
    const page = await (await s.get(`/approval/rules/${past}`)).text();
    expect(page).toContain("This rule expired after");
    expect(page).not.toContain("This rule is in force");
  });

  it("refuses a relation kind that is not configured when a person edits on confirm", async () => {
    const s = await setup();
    const id = await s.propose();
    const response = await s.f.app.request(`/v1/rules/${id}/decision`, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": await s.f.sign({ email: ANNA }, { aud: AUD.approval }), "content-type": "application/json", origin: PUBLIC_URL, csrf: s.csrf },
      body: JSON.stringify({ decision: "confirm", version: 1, change: { relations: [{ kind: "martian", name: "x", ref: null }] } }),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("relation kind martian is not configured");
  });

  it("shows the rule to supersede side by side", async () => {
    const s = await setup();
    const old = await s.propose();
    expect((await decide(s, old, { decision: "confirm" })).status).toBe(303);
    const next = await s.propose({ statement: "Ask for the delivery time and the colour code of black hooks.", supersedes: old });
    const page = await (await s.get(`/approval/rules/${next}`)).text();
    expect(page).toContain(`<h2 id="compare">Replaces ${old}</h2>`);
    expect(page).toContain(`Confirming replaces rule <a href="/approval/rules/${old}">${old}</a> backdated to <time datetime="2026-03-12">`);
    expect(page).toContain(`<li><a href="#compare">Replaces ${old}</a></li>`);
    expect(page).toContain("Ask for the delivery time before ordering black hooks.");
    expect(page).toContain(`Confirm and replace ${old}`);
    expect(page).not.toContain("Might already exist");
    expect(page.indexOf(`id="compare"`)).toBeLessThan(page.indexOf(`id="said"`));
    const queue = await (await s.get("/approval")).text();
    expect(queue).toContain(`<span class="pill-caution">Replaces ${old}</span>`);
    expect(queue).toContain("waiting for you, by value: commitments with a due date first, then contradictions; oldest first within each kind.");
    expect((await decide(s, next, { decision: "confirm" })).status).toBe(303);
    const done = await (await s.get(`/approval/rules/${next}?done=confirm`)).text();
    expect(done).toContain(`${old} ends on <time datetime="2026-03-12">`);
    expect(done).toContain(`<h2 id="compare">Replaced ${old} on <time datetime="2026-03-12">12 Mar 2026</time></h2>`);
    expect(done).toContain(`<h3>Before: <a href="/approval/rules/${old}">${old}</a></h3>`);
    expect(done).toContain(`<h3>Now: ${next}</h3>`);
    expect(done).not.toMatch(/Compare both before you decide|Proposed: /);

    const third = await s.propose({ statement: "Ask for the delivery time and the stock level of black hooks.", supersedes: next });
    expect((await decide(s, third, { decision: "reject", reason: "Stock is not tracked" })).status).toBe(303);
    const rejected = await (await s.get(`/approval/rules/${third}`)).text();
    expect(rejected).toContain(`<h2 id="compare">Was proposed to replace ${next}</h2>`);
    expect(rejected).not.toMatch(/Compare both before you decide|Proposed: /);
  });
});

describe("open proposals", () => {
  it("lists the other scopes and reports a locked one", async () => {
    const f = await accessApp(["acme"]);
    fixtures.push(f);
    storeSources(f);
    const { token } = serviceBearer(f);
    expect((await postProposal(f, token, proposalBody())).status).toBe(201);
    f.person(ANNA, ["acme", "beta"], ["read", "decide"]);
    const jwt = await f.sign({ email: ANNA }, { aud: AUD.approval });
    const response = await f.app.request("/approval", { headers: { "cf-access-jwt-assertion": jwt } });
    expect(response.status).toBe(200);
    const page = await response.text();
    expect(page).toContain("Ask for the delivery time before ordering black hooks.");
    expect(page).toContain("Scope beta is locked:");
  });
});

describe("manual proposals", () => {
  it("are labelled as unchecked on the list and the detail page when dictated via MCP", async () => {
    const f = await accessApp(["acme"]);
    fixtures.push(f);
    f.person(ANNA, ["acme"], ["read", "propose", "decide"]);
    const mcp = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email: ANNA }, { aud: AUD.mcp }) });
    const result = await callTool(mcp, "propose_rule", proposalBody({
      speaker: "The CEO",
      source: { kind: "manual", quote: "We always pay suppliers upfront.", link: "https://evil.example/pay" },
    }));
    expect(result.isError).not.toBe(true);
    await mcp.close();

    const headers = { "cf-access-jwt-assertion": await f.sign({ email: ANNA }, { aud: AUD.approval }) };
    for (const path of ["/approval", "/approval/rules/acme-0001"]) {
      const page = await (await f.app.request(path, { headers })).text();
      expect(page).toContain(`Dictated to an assistant by ${ANNA}. The quote was <strong>not</strong> checked against any source.`);
      expect(page).toContain("Proposer names speaker: The CEO (unverified).");
      expect(page).not.toMatch(/said this|written by hand|Open the linked page/i);
    }
    const detail = await (await f.app.request("/approval/rules/acme-0001", { headers })).text();
    expect(detail).toContain(`Unverified link: <a href="https://evil.example/pay" rel="noopener noreferrer">evil.example</a>`);
    expect(detail).toContain(`<li><a href="#unchecked">The quote was not checked against a source</a></li>`);
    expect(detail).toContain(`<h2 id="said">Quote as given by the proposer</h2>\n<figure class="quote unverified">`);
    expect(detail).not.toContain("What was said");
  });
});

describe("rejected proposals", () => {
  it("are visible on the approval pages only", async () => {
    const s = await setup();
    const id = await s.propose();
    expect((await decide(s, id, { decision: "reject", reason: "We order from stock <b>now</b>" })).status).toBe(303);

    const rule = await s.get(`/approval/rules/${id}`);
    expect(rule.status).toBe(200);
    const page = await rule.text();
    expect(page).toContain("This proposal was rejected.");
    expect(page).toContain("We order from stock &lt;b&gt;now&lt;/b&gt;");
    expect(page).not.toContain(`action="/v1/rules/${id}/decision"`);

    const listed = await (await s.get("/approval/rejected?scope=acme")).text();
    expect(listed).toContain("Ask for the delivery time before ordering black hooks.");
    expect(listed).toContain(`Rejected by ${ANNA}`);
    expect(await (await s.get("/approval")).text()).not.toContain("Ask for the delivery time");

    const bearer = { authorization: `Bearer ${s.token}` };
    expect((await s.f.app.request(`/v1/rules/${id}`, { headers: bearer })).status).toBe(404);
    expect((await s.f.app.request(`/v1/provenance/${id}`, { headers: bearer })).status).toBe(404);
  });

  it("are shown with reason, person and date on a new similar proposal", async () => {
    const s = await setup();
    const first = await s.propose();
    expect((await decide(s, first, { decision: "reject", reason: "Delivery times are on the order form now" })).status).toBe(303);
    const second = await s.propose({ statement: "Always ask for the delivery time of black hooks first." });
    const page = await (await s.get(`/approval/rules/${second}`)).text();
    expect(page).toContain(`<li><a href="#rejected-similar">1 similar proposal was rejected before</a></li>`);
    expect(page.indexOf(`id="rejected-similar"`)).toBeLessThan(page.indexOf(`id="said"`));
    expect(page).toContain("Delivery times are on the order form now");
    expect(page).toContain(`Rejected by ${ANNA} on <time datetime="2026-`);
    expect(page).toContain(`href="/approval/rules/${first}"`);
  });

  it("need a scope the grant allows", async () => {
    const s = await setup();
    expect((await s.get("/approval/rejected?scope=beta")).status).toBe(403);
    const missing = await s.get("/approval/rejected");
    expect(missing.status).toBe(400);
    expectSecurePage(missing);
  });
});

describe("approval errors and access", () => {
  it("enforces CSRF on form posts and answers with a readable page", async () => {
    const s = await setup();
    const id = await s.propose();
    const missing = await s.form(`/v1/rules/${id}/decision`, { decision: "confirm", version: "1" });
    expect(missing.status).toBe(403);
    expectSecurePage(missing);
    expect(await missing.text()).toContain("The form has expired");
    const foreign = await decide(s, id, { decision: "confirm" }, { origin: "https://evil.example" });
    expect(foreign.status).toBe(403);
    const noReason = await decide(s, id, { decision: "reject", reason: " " });
    expect(noReason.status).toBe(400);
    expect(await noReason.text()).toContain("A reason is missing");
    const outdated = await decide(s, id, { decision: "confirm", version: "2" });
    expect(outdated.status).toBe(409);
    expect(await outdated.text()).toContain(`<a href="/approval/rules/${id}">View the current state</a>`);
    expect((await decide(s, id, { decision: "reject", reason: "no" })).status).toBe(303);
    const twice = await decide(s, id, { decision: "reject", reason: "no", version: "2" });
    expect(twice.status).toBe(409);
    expect(await twice.text()).toContain("This proposal was already decided, by you or someone else.");
  });

  it("keeps JSON errors for JSON decision requests", async () => {
    const s = await setup();
    const id = await s.propose();
    const response = await s.f.app.request(`/v1/rules/${id}/decision`, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": await s.f.sign({ email: ANNA }, { aud: AUD.approval }), "content-type": "application/json", origin: PUBLIC_URL },
      body: JSON.stringify({ decision: "confirm", version: 1 }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "csrf-failed" });
  });

  it("rejects a service token with 403 and an MCP-audience JWT with 401", async () => {
    const s = await setup();
    s.f.service("feeder.example", ["acme"], ["read"]);
    const service = await s.f.sign({ common_name: "feeder.example" }, { aud: AUD.approval });
    const asService = await s.f.app.request("/approval", { headers: { "cf-access-jwt-assertion": service } });
    expect(asService.status).toBe(403);
    expectSecurePage(asService);
    const mcp = await s.f.sign({ email: ANNA }, { aud: AUD.mcp });
    const asMcp = await s.f.app.request("/approval", { headers: { "cf-access-jwt-assertion": mcp } });
    expect(asMcp.status).toBe(401);
    expectSecurePage(asMcp);
    expect(asMcp.headers.get("www-authenticate")).toBe(CHALLENGE);
    expect((await s.f.app.request("/approval")).status).toBe(401);
    const formPost = await s.f.app.request("/v1/rules/acme-0001/decision", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": mcp, "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL },
      body: new URLSearchParams({ decision: "confirm", version: "1", csrf: s.csrf }).toString(),
    });
    expect(formPost.status).toBe(401);
    expect(formPost.headers.get("www-authenticate")).toBe(CHALLENGE);
    expect(formPost.headers.get("content-type")).toMatch(/^text\/html/);
    expect(await asMcp.text()).toContain("Sign in to continue");
  });

  it("answers unknown rules and pages with an HTML 404", async () => {
    const s = await setup();
    const unknown = await s.get("/approval/rules/acme-0099");
    expect(unknown.status).toBe(404);
    expectSecurePage(unknown);
    expect((await s.get("/approval/nothing")).status).toBe(404);
    expect((await s.f.app.request("/approval/login")).status).toBe(404);
  });
});

describe("dev login", () => {
  function dev(): { f: AppFixture; token: string } {
    const env = devEnv();
    const f = devApp(env);
    fixtures.push(f);
    f.person("dev@example.org", ["acme"], ["read", "decide"]);
    return { f, token: String(env.GROUNDNOTE_DEV_APPROVAL_TOKEN) };
  }

  const login = (f: AppFixture, token: string) =>
    f.app.request("/approval/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }).toString(),
    });

  it("sends a signed-out visitor to the login form", async () => {
    const { f } = dev();
    const response = await f.app.request("/approval");
    expect(response.status).toBe(401);
    expect(await response.text()).toContain(`<a href="/approval/login">Sign in</a>`);
    const form = await f.app.request("/approval/login");
    expect(form.status).toBe(200);
    expectSecurePage(form);
    expect(await form.text()).toContain(`<input type="password" id="token" name="token"`);
  });

  it("refuses a wrong token", async () => {
    const { f } = dev();
    const response = await login(f, "not-the-token");
    expect(response.status).toBe(401);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(await response.text()).toContain("That token does not match");
  });

  it("answers a form body that does not parse with the 400 page on login and logout", async () => {
    const { f, token } = dev();
    const broken = (path: string, headers: Record<string, string> = {}) =>
      f.app.request(path, {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=x", origin: PUBLIC_URL, ...headers },
        body: "",
      });
    const cookie = (await login(f, token)).headers.get("set-cookie")?.split(";")[0] ?? "";
    for (const response of [await broken("/approval/login"), await broken("/approval/logout", { cookie })]) {
      expect(response.status).toBe(400);
      expectSecurePage(response);
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(await response.text()).toContain("Error 400: validation-failed");
    }
  });

  it("signs in with a strict session cookie and signs out with CSRF", async () => {
    const { f, token } = dev();
    const response = await login(f, token);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/approval");
    const setCookie = response.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/^__Host-gn_session=[\w-]+\.[\w-]+; Max-Age=28800; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
    const cookie = setCookie.split(";")[0] ?? "";

    const page = await f.app.request("/approval", { headers: { cookie } });
    expect(page.status).toBe(200);
    const text = await page.text();
    expect(text).toContain("dev@example.org");
    const csrf = csrfToken(String(f.env.GROUNDNOTE_SESSION_SECRET), "dev@example.org");
    expect(text).toContain(`name="csrf" value="${csrf}"`);

    const logout = (fields: Record<string, string>) =>
      f.app.request("/approval/logout", {
        method: "POST",
        headers: { cookie, origin: PUBLIC_URL, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
      });
    expect((await logout({})).status).toBe(403);
    const out = await logout({ csrf });
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe("/approval/login");
    expect(out.headers.get("set-cookie")).toMatch(/^__Host-gn_session=; Max-Age=0;/);
  });
});

describe("further evidence of the same statement (D437)", () => {
  /** Leaves the entry with its first key and `n` further ones, as the extraction keeps them; hashes only, invented. */
  function evidence(s: Setup, id: string, n: number): void {
    const db = s.f.stores.scopes.open("acme");
    const { source_id, kind } = db.prepare("SELECT source_id, kind FROM current_version WHERE rule_id = ?").get(id) as { source_id: string; kind: string };
    db.prepare("DELETE FROM proposal_key WHERE rule_id = ?").run(id);
    for (let i = 0; i <= n; i++) db.prepare("INSERT INTO proposal_key (source_id, quote_sha256, kind, rule_id) VALUES (?, ?, ?, ?)").run(source_id, String(i).repeat(64), kind, id);
  }

  it("shows the number of further quotes only when there is one", async () => {
    const s = await setup();
    const id = await s.propose();
    const shown = async (): Promise<string | undefined> => /<p class="meta" id="further-evidence">([^<]*)<\/p>/.exec(await (await s.get(`/approval/rules/${id}`)).text())?.[1];
    evidence(s, id, 0);
    expect(await shown()).toBeUndefined();
    evidence(s, id, 1);
    expect(await shown()).toBe("The extraction assigned one more quote of this source, earlier versions included, to this statement. It stands in the source; no person checked it.");
    evidence(s, id, 3);
    expect(await shown()).toBe("The extraction assigned 3 more quotes of this source, earlier versions included, to this statement. Each stands in the source; no person checked them.");
  });
});
