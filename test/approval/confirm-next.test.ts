import { afterEach, describe, expect, it } from "vitest";
import { csrfToken } from "../../src/auth/csrf.js";
import type { Db } from "../../src/db/connection.js";
import { accessApp, AUD, body, PUBLIC_URL, type AppFixture } from "../http/fixture.js";
import { postProposal, proposalBody, serviceBearer, storeSources } from "../http/proposal-fixtures.js";

/** P3, D394: confirm or reject on the rule page and go on to the next open proposal of the same exception group. */

const ANNA = "anna@example.org";
const GROUP = "exception:unchecked-quote";
const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

const held = (scope: string, statement: string, topic: string, quote: string): Record<string, unknown> => ({
  scope,
  statement,
  keywords: [topic],
  relations: [{ kind: "product", name: `Thema ${topic}`, ref: null }],
  source: { kind: "manual", quote, link: null },
});

async function setup() {
  const f = await accessApp(["acme", "beta"], { config: { approval: { mode: "manual" }, limits: { requests_per_minute: 1000 } } });
  fixtures.push(f);
  storeSources(f);
  storeSources(f, "beta");
  const { token } = serviceBearer(f, ["acme", "beta"]);
  f.person(ANNA, ["acme", "beta"], ["read", "decide"]);
  const db: Db = f.stores.scopes.open("acme");
  const jwt = () => f.sign({ email: ANNA }, { aud: AUD.approval });
  const csrf = csrfToken(String(f.env.GROUNDNOTE_SESSION_SECRET), ANNA);
  const propose = async (scope: string, statement: string, topic: string, quote: string): Promise<string> => {
    const response = await postProposal(f, token, proposalBody(held(scope, statement, topic, quote)));
    expect(response.status).toBe(201);
    const created = (await body(response)) as { ref: string; adoption: string };
    expect(created.adoption).toBe("review");
    return created.ref.replace(/^rule\/(.+)@\d+$/, "$1");
  };
  const decide = async (id: string, fields: [string, string][]): Promise<Response> => {
    const form = new URLSearchParams([["version", "1"], ...fields, ["csrf", csrf]]);
    return f.app.request(`/v1/rules/${id}/decision`, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": await jwt(), "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL },
      body: form.toString(),
    });
  };
  const get = async (path: string): Promise<Response> => f.app.request(path, { headers: { "cf-access-jwt-assertion": await jwt() } });
  const status = (id: string): string => (db.prepare("SELECT status FROM current_version WHERE rule_id = ?").get(id) as { status: string }).status;
  const json = async (id: string, payload: unknown): Promise<Response> =>
    f.app.request(`/v1/rules/${id}/decision`, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": await jwt(), "content-type": "application/json", origin: PUBLIC_URL, csrf },
      body: JSON.stringify(payload),
    });
  return { f, db, propose, decide, get, status, json };
}

const ruleHref = (id: string, decided?: string): string =>
  `/approval/rules/${id}?group=${encodeURIComponent(GROUP)}${decided === undefined ? "" : `&decided=${decided}`}`;

describe("confirm, next and reject, next on the rule page", () => {
  it("confirm, next goes to the next open proposal of the same exception group, and back to the exceptions page after the last one", async () => {
    const s = await setup();
    const a = await s.propose("acme", "Pallets are counted every Monday morning.", "paletten", "Paletten zählen wir jeden Montag.");
    const b = await s.propose("acme", "Crates are stacked four high at most.", "kisten", "Kisten stapeln wir höchstens vier hoch.");

    const page = await (await s.get(ruleHref(a))).text();
    expect(page).toContain(`<button type="submit" name="next" value="${GROUP}">Confirm, next</button>`);
    expect(page).toContain(`<button class="danger" type="submit" name="next" value="${GROUP}">Reject, next</button>`);
    expect(await (await s.get(`/approval/rules/${a}`)).text()).not.toContain("Confirm, next");

    const first = await s.decide(a, [["decision", "confirm"], ["next", GROUP]]);
    expect(first.status).toBe(303);
    expect(first.headers.get("location")).toBe(ruleHref(b, a));
    expect(s.status(a)).toBe("confirmed");
    const landed = await (await s.get(ruleHref(b, a))).text();
    expect(landed).toContain(`Confirmed ${a}.`);
    expect(await (await s.get(ruleHref(b, b))).text()).not.toContain(`Confirmed ${b}.`);

    const last = await s.decide(b, [["decision", "confirm"], ["next", GROUP]]);
    expect(last.status).toBe(303);
    expect(last.headers.get("location")).toBe("/approval/exceptions?scope=acme#exception-unchecked-quote");
    expect(s.status(b)).toBe("confirmed");
  });

  it("reject, next carries the reason and lands on the next proposal of the group", async () => {
    const s = await setup();
    const a = await s.propose("acme", "Pallets are counted every Monday morning.", "paletten", "Paletten zählen wir jeden Montag.");
    const b = await s.propose("acme", "Crates are stacked four high at most.", "kisten", "Kisten stapeln wir höchstens vier hoch.");

    expect((await s.decide(a, [["decision", "reject"], ["next", GROUP]])).status).toBe(400);
    expect(s.status(a)).toBe("proposed");

    const response = await s.decide(a, [["decision", "reject"], ["reason", "nur eine Vermutung"], ["next", GROUP]]);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(ruleHref(b, a));
    expect(s.status(a)).toBe("rejected");
    expect(s.db.prepare("SELECT kind, reason FROM decision WHERE rule_id = ?").all(a)).toEqual([{ kind: "reject", reason: "nur eine Vermutung" }]);
    expect(await (await s.get(ruleHref(b, a))).text()).toContain(`Rejected ${a}.`);
  });

  it("ignores a next value that is not an exception group, and the JSON decision refuses `next`", async () => {
    const s = await setup();
    const a = await s.propose("acme", "Pallets are counted every Monday morning.", "paletten", "Paletten zählen wir jeden Montag.");
    const b = await s.propose("acme", "Crates are stacked four high at most.", "kisten", "Kisten stapeln wir höchstens vier hoch.");
    const c = await s.propose("acme", "Boxes are labelled with the batch number.", "etikett", "Kartons bekommen die Chargennummer.");

    for (const [id, next] of [[a, "mode-manual"], [b, "exception:secret"], [c, "https://evil.example/"]] as const) {
      const response = await s.decide(id, [["decision", "confirm"], ["next", next]]);
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(`/approval/rules/${id}?done=confirm`);
    }
    for (const query of ["group=mode-manual", "group=exception:secret", `group=${encodeURIComponent(GROUP)}&decided=nope`, "next=x"]) {
      expect((await s.get(`/approval/rules/${a}?${query}`)).status).toBe(400);
    }

    const d = await s.propose("acme", "Bins are emptied every Friday evening.", "behälter", "Behälter leeren wir freitags.");
    const refused = await s.json(d, { decision: "confirm", version: 1, next: GROUP });
    expect(refused.status).toBe(400);
    expect(s.status(d)).toBe("proposed");
  });

  it("next never leaves the scope", async () => {
    const s = await setup();
    const a = await s.propose("acme", "Pallets are counted every Monday morning.", "paletten", "Paletten zählen wir jeden Montag.");
    await s.propose("beta", "Crates are stacked four high at most.", "kisten", "Kisten stapeln wir höchstens vier hoch.");

    const response = await s.decide(a, [["decision", "confirm"], ["next", GROUP]]);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/approval/exceptions?scope=acme#exception-unchecked-quote");
  });
});
