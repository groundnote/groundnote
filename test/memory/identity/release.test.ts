import { afterEach, describe, expect, it } from "vitest";
import { csrfToken } from "../../../src/auth/csrf.js";
import { ApprovalConfig } from "../../../src/config/approval.js";
import { DEFAULT_ENTITY_TYPES, GraphConfig } from "../../../src/graph/config.js";
import { jsonLogger } from "../../../src/log.js";
import { accessApp, AUD, PUBLIC_URL, type AppFixture } from "../../http/fixture.js";
import { decide } from "../../../src/decision/decide.js";
import { resolveOptions } from "../../../src/search/lexical/options.js";
import { intakeLink } from "../../../src/structure/policy/intake.js";
import { insert, jamieSource, NOW, ruleRow, version } from "../../support/db.js";
import { closeIdentityFixtures, identityWorld, seedAt } from "./support.js";

afterEach(closeIdentityFixtures);
const apps: AppFixture[] = [];
afterEach(() => {
  for (const f of apps.splice(0)) f.close();
});

const RULE = "acme-0001";

/** A proposed rule and a link from it to a confirmed entity: the link waits for its rule end (end-unconfirmed). */
function setup() {
  const w = identityWorld();
  const db = w.open("acme");
  insert(db, "source", jamieSource());
  insert(db, "rule", ruleRow(1));
  insert(db, "rule_version", version({ rule_id: RULE, statement: "Lieferzeit immer vorher erfragen." }));
  const entity = seedAt(db, "entity/acme-e0001", "Einkauf", "department");
  const answer = intakeLink({ ...w.f.deps, db }, { from_ref: `rule/${RULE}`, to_ref: `entity/${entity}`, type: "concerns", confidence: 0.9, reason: "the rule is about it" }, { approval: w.person.approval, log: w.person.log });
  expect(answer.reasons).toEqual(["end-unconfirmed"]);
  const context = {
    grantId: "person:7",
    identity: "anna@example.org",
    now: NOW,
    lexical: resolveOptions({}),
    structure: { approval: w.person.approval, scope: "acme", zone: "Europe/Berlin", log: w.person.log },
  };
  const adopted = () => db.prepare("SELECT count(*) AS n FROM structure_adoption WHERE target = ?").get(`link/${answer.link.id ?? ""}`) as { n: number };
  return { db, context, adopted };
}

describe("a link waiting for its rule end (D309)", () => {
  it("is adopted once a person confirms the rule", () => {
    const s = setup();
    expect(decide(s.db, RULE, { decision: "confirm", version: 1 }, s.context).ok).toBe(true);
    expect(s.adopted().n).toBe(1);
  });

  it("keeps waiting when the rule is rejected", () => {
    const s = setup();
    expect(decide(s.db, RULE, { decision: "reject", version: 1, reason: "falsch verstanden" }, s.context).ok).toBe(true);
    expect(s.adopted().n).toBe(0);
  });
});

describe("over the HTTP route", () => {
  it("confirming the rule through POST /v1/rules/:id/decision adopts the waiting link", async () => {
    const f = await accessApp(["acme"], { config: { approval: { mode: "autonomous" } } });
    apps.push(f);
    f.person("anna@example.org", ["acme"], ["read", "decide"]);
    const jwt = await f.sign({ email: "anna@example.org" }, { aud: AUD.approval });
    const csrf = csrfToken(String(f.env.GROUNDNOTE_SESSION_SECRET), "anna@example.org");
    const db = f.stores.scopes.open("acme");
    insert(db, "source", jamieSource());
    insert(db, "rule", ruleRow(1));
    insert(db, "rule_version", version({ rule_id: RULE, statement: "Lieferzeit immer vorher erfragen." }));
    const entity = seedAt(db, "entity/acme-e0001", "Einkauf", "department");
    const deps = {
      db,
      scope: "acme",
      allowedScopes: new Set(["acme"]),
      graph: GraphConfig.parse({ entity_types: [...DEFAULT_ENTITY_TYPES] }),
      zone: "Europe/Berlin",
      publicUrl: PUBLIC_URL,
      now: NOW,
      actor: { grantId: "service:1", channel: "api" as const, canRead: true },
    };
    const log = jsonLogger(() => undefined);
    const answer = intakeLink(deps, { from_ref: `rule/${RULE}`, to_ref: `entity/${entity}`, type: "concerns", confidence: 0.9, reason: "the rule is about it" }, { approval: ApprovalConfig.parse({ mode: "autonomous" }), log });
    expect(answer.reasons).toEqual(["end-unconfirmed"]);
    const response = await f.app.request(`/v1/rules/${RULE}/decision`, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json", origin: PUBLIC_URL, csrf },
      body: JSON.stringify({ decision: "confirm", version: 1 }),
    });
    expect(response.status).toBe(200);
    expect(db.prepare("SELECT count(*) AS n FROM structure_adoption WHERE target = ?").get(`link/${answer.link.id ?? ""}`)).toEqual({ n: 1 });
  });
});

describe("a judged link waiting for its rule end", () => {
  it("is held for its verdict once the rule is confirmed, never adopted without one", () => {
    const w = identityWorld();
    const db = w.open("acme");
    insert(db, "source", jamieSource());
    insert(db, "rule", ruleRow(1));
    insert(db, "rule_version", version({ rule_id: RULE, statement: "Lieferzeit immer vorher erfragen." }));
    insert(db, "rule", ruleRow(2));
    insert(db, "rule_version", version({ rule_id: "acme-0002", statement: "Vor der Bestellung die Lieferzeit klären." }));
    insert(db, "rule_version", version({ rule_id: "acme-0002", statement: "Vor der Bestellung die Lieferzeit klären.", version: 2, status: "confirmed", reason: "confirmed", changed_by: "person:1" }));
    const answer = intakeLink({ ...w.f.deps, db }, { from_ref: `rule/${RULE}`, to_ref: "rule/acme-0002", type: "corroborates", confidence: 0.9, reason: "the same statement" }, { approval: w.person.approval, log: w.person.log });
    expect(answer.reasons).toEqual(["end-unconfirmed"]);
    const context = { grantId: "person:7", identity: "anna@example.org", now: NOW, lexical: resolveOptions({}), structure: { approval: w.person.approval, scope: "acme", zone: "Europe/Berlin", log: w.person.log } };
    expect(decide(db, RULE, { decision: "confirm", version: 1 }, context).ok).toBe(true);
    expect(db.prepare("SELECT count(*) AS n FROM structure_adoption WHERE target = ?").get(`link/${answer.link.id ?? ""}`)).toEqual({ n: 0 });
    expect(db.prepare("SELECT settled_at FROM relation_hold WHERE link_id = ?").get(answer.link.id)).toEqual({ settled_at: null });
  });
});

describe("a judged link with both rule ends open", () => {
  it("is not held when only one end is confirmed", () => {
    const w = identityWorld();
    const db = w.open("acme");
    insert(db, "source", jamieSource());
    for (const n of [1, 2]) {
      insert(db, "rule", ruleRow(n));
      insert(db, "rule_version", version({ rule_id: `acme-000${String(n)}`, statement: `Lieferzeit immer vorher erfragen, Fall ${String(n)}.` }));
    }
    const answer = intakeLink({ ...w.f.deps, db }, { from_ref: `rule/${RULE}`, to_ref: "rule/acme-0002", type: "corroborates", confidence: 0.9, reason: "the same statement" }, { approval: w.person.approval, log: w.person.log });
    expect(answer.reasons).toEqual(["end-unconfirmed"]);
    const context = { grantId: "person:7", identity: "anna@example.org", now: NOW, lexical: resolveOptions({}), structure: { approval: w.person.approval, scope: "acme", zone: "Europe/Berlin", log: w.person.log } };
    expect(decide(db, RULE, { decision: "confirm", version: 1 }, context).ok).toBe(true);
    expect(db.prepare("SELECT count(*) AS n FROM relation_hold").get()).toEqual({ n: 0 });
  });
});
