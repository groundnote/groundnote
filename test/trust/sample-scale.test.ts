import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { brakeOf, FIRST_DECISION_AFTER, sampledSince } from "../../src/trust/sample.js";
import { closeStores, insert, jamieSource, openStores, ruleRow, tempDir, version, type Stores } from "../support/db.js";

// #409 R8: the brake over many sample items reads each decision through the index of scope 0067, with statements prepared
// once a call, not once an item. No time bound: the plan and the count of prepared statements are the proof. Invented data.

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

const ADOPTED = "2026-01-05T10:00:00Z";

/** `count` adoptions by mode, drawn in samples of 50 a week, each reviewed by a person after its draw. */
function sampledScope(count: number): Db {
  const stores = openStores(tempDir());
  opened.push(stores);
  stores.scopes.create("acme");
  const db = stores.scopes.open("acme");
  db.transaction(() => {
    insert(db, "source", jamieSource());
    for (let seq = 1; seq <= count; seq++) {
      const rule = ruleRow(seq);
      const id = String(rule.id);
      insert(db, "rule", rule);
      insert(db, "rule_version", version({ rule_id: id }));
      const classification = insert(db, "classification", {
        rule_id: id, version: 1, ruleset: "r15", mode: "autonomous", classes: "[]", exceptions: "[]", patterns: "[]", detector: "[]", sender: "internal",
        sender_basis: "domain", model: null, outcome: "auto", reasons: "[]", basis: "mode-autonomous", classified_at: ADOPTED, trust: null, trust_bases: "[]",
      });
      insert(db, "rule_version", version({ rule_id: id, version: 2, status: "confirmed", reason: "auto-adopted by policy@r15 (autonomous)", changed_by: "policy@r15", changed_at: ADOPTED }));
      const decision = insert(db, "decision", {
        rule_id: id, version: 1, kind: "confirm", origin: "auto", decided_by: "policy@r15", decided_by_identity: null, decided_at: ADOPTED, reason: null, new_version: 2,
        mode: "autonomous", classification_id: Number(classification.lastInsertRowid),
      });
      const week = Math.floor((seq - 1) / 50);
      const drawnAt = new Date(Date.parse("2026-01-12T08:00:00Z") + week * 7 * 86_400_000).toISOString();
      if ((seq - 1) % 50 === 0) insert(db, "auto_sample", { week: `20${String(30 + Math.floor(week / 52))}-W${String((week % 52) + 1).padStart(2, "0")}`, drawn_at: drawnAt, population: 50, size: 50 });
      const sample = db.prepare("SELECT max(id) FROM auto_sample").pluck().get() as number;
      insert(db, "auto_sample_item", { sample_id: sample, rule_id: id, version: 2, decision_id: Number(decision.lastInsertRowid) });
      insert(db, "decision", { rule_id: id, version: 2, kind: "review", origin: "grant", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: drawnAt, reason: null, new_version: null });
    }
  })();
  return db;
}

/** Counts the statements a call prepares. */
function counting(db: Db): { db: Db; prepared: () => number } {
  let prepared = 0;
  const proxy = new Proxy(db, {
    get(target, property) {
      if (property === "prepare") {
        return (sql: string) => {
          prepared += 1;
          return target.prepare(sql);
        };
      }
      const value: unknown = Reflect.get(target, property);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { db: proxy, prepared: () => prepared };
}

describe("the brake over many sample items (#409 R8)", () => {
  it("reads the first decision after an adoption through decision_rule_id", () => {
    const db = sampledScope(1);
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${FIRST_DECISION_AFTER}`).all("acme-0001", 1, ADOPTED) as { detail: string }[];
    expect(plan.map((row) => row.detail).join(" | ")).toMatch(/SEARCH decision USING (COVERING )?INDEX decision_rule_id \(rule_id=\? AND id>\?\)/);
  });

  it("prepares the same few statements for 3000 items as for 50, and judges every one", () => {
    const small = counting(sampledScope(50));
    const large = counting(sampledScope(3000));
    const now = new Date("2026-03-01T00:00:00Z");
    expect(brakeOf(small.db, now, new Set())).toMatchObject({ engaged: false });
    expect(brakeOf(large.db, now, new Set())).toMatchObject({ engaged: false });
    expect(large.prepared()).toBe(small.prepared());
    expect(large.prepared()).toBeLessThan(10);
    const verdicts = sampledSince(large.db, new Date(0), new Set());
    expect(verdicts).toHaveLength(3000);
    expect(verdicts.every((item) => item.verdict === "right")).toBe(true);
  });
});
