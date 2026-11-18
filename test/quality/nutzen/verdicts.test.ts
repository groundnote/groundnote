import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../../src/db/connection.js";
import { decide } from "../../../src/decision/decide.js";
import { retract } from "../../../src/decision/policy/retract.js";
import { judgeShown } from "../../../src/quality/nutzen/verdicts.js";
import { DEFAULT_OPTIONS } from "../../../src/search/lexical/options.js";
import { DECIDE_STRUCTURE } from "../../memory/identity/support.js";
import { closeStores, insert, jamieSource, NOW, openStores, ruleRow, tempDir, version, type Stores } from "../../support/db.js";

// Lagged verdicts of the use watch (architecture.md §17.8, V5). Invented data only.

const stores: Stores[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) closeStores(s);
});

const idOf = (seq: number): string => `acme-${String(seq).padStart(4, "0")}`;
const refOf = (seq: number, n = 1): string => `rule/${idOf(seq)}@${String(n)}`;
const person = { grantId: "person:9", identity: "anna@example.org", now: NOW, lexical: DEFAULT_OPTIONS, structure: DECIDE_STRUCTURE };

/** `rules` proposals, each shown unconfirmed at version 1 by the previous run. */
function scope(rules: number): Db {
  const s = openStores(tempDir());
  stores.push(s);
  s.scopes.create("acme");
  const db = s.scopes.open("acme");
  insert(db, "source", jamieSource());
  for (let seq = 1; seq <= rules; seq++) {
    insert(db, "rule", ruleRow(seq));
    insert(db, "rule_version", version({ rule_id: idOf(seq) }));
  }
  return db;
}

/** Version 2 confirmed, decided as given. */
function confirmedAs(db: Db, seq: number, decision: Record<string, unknown>): void {
  const current = db.prepare("SELECT * FROM current_version WHERE rule_id = ?").get(idOf(seq)) as Record<string, unknown>;
  insert(db, "rule_version", { ...current, version: 2, status: "confirmed", reason: "confirmed", changed_at: "2026-10-01T08:00:00Z" });
  insert(db, "decision", { rule_id: idOf(seq), version: 1, kind: "confirm", decided_at: "2026-10-01T08:00:00Z", new_version: 2, ...decision });
}

/** The policy adopts proposal `seq` on a classification of outcome `auto`. */
function adoptByPolicy(db: Db, seq: number): void {
  insert(db, "classification", {
    rule_id: idOf(seq), version: 1, ruleset: "r1", mode: "classified", classes: "[]", exceptions: "[]", patterns: "[]", detector: "[]", sender: "internal", sender_basis: "domain",
    model: null, outcome: "auto", reasons: "[]", basis: "class:rule", classified_at: "2026-10-01T08:00:00Z",
  });
  const classification = db.prepare("SELECT max(id) FROM classification WHERE rule_id = ?").pluck().get(idOf(seq)) as number;
  confirmedAs(db, seq, { origin: "auto", decided_by: "policy@r1", mode: "classified", classification_id: classification });
}

describe("judgeShown: a person's verdict on the heads a run showed unconfirmed (§17.8)", () => {
  it("counts confirmed and reviewed as right, rejected and revoked as wrong; no verdict and a gone ref are unjudged", () => {
    const db = scope(5);
    expect(decide(db, idOf(1), { decision: "confirm", version: 1 }, person).ok).toBe(true);
    expect(decide(db, idOf(2), { decision: "reject", version: 1, reason: "stimmt nicht" }, person).ok).toBe(true);
    // confirmed first and revoked later: the newest verdict counts
    expect(decide(db, idOf(3), { decision: "confirm", version: 1 }, person).ok).toBe(true);
    expect(decide(db, idOf(3), { decision: "revoke", version: 2, reason: "überholt", valid_until: "2026-11-05" }, person).ok).toBe(true);
    const shown = [refOf(1), refOf(2), refOf(3), refOf(4), refOf(9), refOf(5, 7)];
    expect(judgeShown(db, shown)).toEqual({ unconfirmed_wrong: { numerator: 2, denominator: 3 }, unconfirmed_unjudged: 3 });
  });

  it("never counts the policy as a verdict: an auto-adopted head, also retracted later by a service or a person, stays unjudged; an attest is right (R4)", () => {
    const db = scope(4);
    for (const seq of [1, 2, 3]) adoptByPolicy(db, seq);
    const retracted = (grantId: string, identity: string | null) => ({ grantId, identity, now: NOW, zone: "Europe/Berlin", lexical: DEFAULT_OPTIONS });
    expect(retract(db, idOf(2), { version: 2, reason: "Quelle widerrufen" }, retracted("service:1", null)).ok).toBe(true);
    expect(retract(db, idOf(3), { version: 2, reason: "zurückgenommen" }, retracted("person:9", "anna@example.org")).ok).toBe(true);
    // what attest() writes (test/decision/attest.test.ts): a person's confirm with reason attest:<via>
    confirmedAs(db, 4, { origin: "grant", decided_by: "person:9", decided_by_identity: "anna@example.org", reason: "attest:mcp" });
    expect(judgeShown(db, [refOf(1), refOf(2), refOf(3), refOf(4)])).toEqual({ unconfirmed_wrong: { numerator: 0, denominator: 1 }, unconfirmed_unjudged: 3 });
  });

  it("reads only verdicts at or after the version shown, and refs without a version as gone", () => {
    const db = scope(1);
    expect(decide(db, idOf(1), { decision: "confirm", version: 1 }, person).ok).toBe(true);
    // the run showed version 2 unconfirmed (it is confirmed, so a later run would not show it): no verdict since
    expect(judgeShown(db, [refOf(1, 2), `rule/${idOf(1)}`])).toEqual({ unconfirmed_wrong: { numerator: 0, denominator: 0 }, unconfirmed_unjudged: 2 });
    expect(judgeShown(db, [refOf(1, 1)])).toEqual({ unconfirmed_wrong: { numerator: 0, denominator: 1 }, unconfirmed_unjudged: 0 });
  });
});
