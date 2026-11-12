import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../../src/db/connection.js";
import { scopeFacts } from "../../../src/quality/facts.js";
import { scopeDbWith } from "../../helpers/migrate-with.js";
import { insert, jamieSource, ruleRow, version } from "../../support/db.js";

const open: Db[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

const AT = "2026-03-12T11:00:00Z";

function autoAdopt(db: Db, ruleId: string): void {
  const { lastInsertRowid } = insert(db, "classification", {
    rule_id: ruleId, version: 1, ruleset: "r1", mode: "autonomous", classes: "[]", exceptions: "[]", patterns: "[]", detector: "[]",
    sender: "internal", sender_basis: "test", model: null, outcome: "auto", reasons: "[]", basis: "test", classified_at: AT,
  });
  insert(db, "rule_version", version({ rule_id: ruleId, version: 2, status: "confirmed", changed_by: "policy@r1", changed_at: AT }));
  insert(db, "decision", { rule_id: ruleId, version: 1, kind: "confirm", origin: "auto", decided_by: "policy@r1", decided_at: AT, new_version: 2, mode: "autonomous", classification_id: Number(lastInsertRowid) });
}

describe("scopeFacts over a scope file", () => {
  it("counts proposals, auto-adoptions, retracts and superseded entries", () => {
    const db = scopeDbWith([]);
    open.push(db);
    insert(db, "source", jamieSource());
    for (const seq of [1, 2, 3]) {
      insert(db, "rule", ruleRow(seq));
      insert(db, "rule_version", version({ rule_id: `acme-000${String(seq)}` }));
    }
    autoAdopt(db, "acme-0001");
    autoAdopt(db, "acme-0002");
    // A retract writes a superseded version with `valid_until`, as src/decision/policy/retract.ts does.
    insert(db, "rule_version", version({ rule_id: "acme-0002", version: 3, status: "superseded", valid_until: "2026-03-12", reason: "retracted in test", changed_by: "person:1", changed_at: AT }));
    insert(db, "decision", { rule_id: "acme-0002", version: 2, kind: "retract", origin: "grant", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT, reason: "retracted in test", new_version: 3 });
    insert(db, "rule_version", version({ rule_id: "acme-0003", version: 2, status: "confirmed", changed_at: AT }));
    insert(db, "rule_version", version({ rule_id: "acme-0003", version: 3, status: "superseded", valid_until: "2026-03-12", changed_at: AT }));

    const facts = scopeFacts(db, "service:extraction");
    expect(facts.proposals()).toBe(3);
    expect(facts.adoption()).toEqual([{ kind: "rule", adopted: 2, retracted: 1 }]);
    expect([...facts.superseded()].sort()).toEqual(["rule/acme-0002", "rule/acme-0003"]);
  });
});
