import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../../src/db/connection.js";
import { decide } from "../../../src/decision/decide.js";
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

  it("reads only verdicts at or after the version shown, and refs without a version as gone", () => {
    const db = scope(1);
    expect(decide(db, idOf(1), { decision: "confirm", version: 1 }, person).ok).toBe(true);
    // the run showed version 2 unconfirmed (it is confirmed, so a later run would not show it): no verdict since
    expect(judgeShown(db, [refOf(1, 2), `rule/${idOf(1)}`])).toEqual({ unconfirmed_wrong: { numerator: 0, denominator: 0 }, unconfirmed_unjudged: 2 });
    expect(judgeShown(db, [refOf(1, 1)])).toEqual({ unconfirmed_wrong: { numerator: 0, denominator: 1 }, unconfirmed_unjudged: 0 });
  });
});
