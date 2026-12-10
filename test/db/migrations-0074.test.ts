import { join } from "node:path";
import Database from "better-sqlite3";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { openConnection } from "../../src/db/connection.js";
import { migrate } from "../../src/db/migrate.js";
import { BACK_STEPS, heldBack } from "../../src/db/migrations/scope/0074-discard-original-back.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { NOW, tempDir } from "../support/db.js";

// Migration 0074 (A-8857): the guards walk back from the one row instead of reading the view `discard_original` whole.
// The walk must say exactly what the view says, for chains shorter and longer than its unrolled steps.

/** The view and the four guards as the migrated scope file holds them. */
function migrated(): { view: string; triggers: Map<string, string> } {
  const db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(db, scopeMigrations, (v) => {
    db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, NOW.toISOString());
  });
  const view = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'discard_original'").pluck().get() as string;
  const rows = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%is-original%'").all() as { name: string; sql: string }[];
  db.close();
  return { view, triggers: new Map(rows.map((r) => [r.name, r.sql])) };
}

const IDS = Array.from({ length: 12 }, (_, i) => `r${String(i)}`);

describe("migration 0074", () => {
  const { view, triggers } = migrated();

  it("leaves every guard of an original on the walk back, none on the whole view first", () => {
    expect([...triggers.keys()].sort()).toEqual(["discard_policy_rejection_original", "proposal_expiry_original", "proposal_replaced_original", "standing_discard_rejection_decision"]);
    for (const sql of triggers.values()) {
      expect(sql).toContain("x1.by_rule_id = NEW.rule_id");
      // The view is asked only behind a chain longer than the unrolled steps.
      expect(sql).toContain(`EXISTS (SELECT 1 FROM proposal_replaced y WHERE y.by_rule_id = x${String(BACK_STEPS)}.rule_id) AND NEW.rule_id IN (SELECT rule_id FROM discard_original)`);
    }
  });

  it("answers exactly as the view for any originals and chains of replacement", () => {
    const edges = fc.uniqueArray(fc.record({ from: fc.constantFrom(...IDS), to: fc.option(fc.constantFrom(...IDS), { nil: null }) }), { selector: (e) => e.from, maxLength: 12 });
    const originals = fc.array(fc.constantFrom(...IDS), { maxLength: 4 });
    fc.assert(
      fc.property(edges, originals, (replaced, held) => {
        const db = new Database(":memory:");
        db.exec("CREATE TABLE standing_discard_rejection (original_rule_id TEXT); CREATE TABLE proposal_replaced (rule_id TEXT PRIMARY KEY, by_rule_id TEXT);");
        db.exec(view);
        for (const id of held) db.prepare("INSERT INTO standing_discard_rejection VALUES (?)").run(id);
        for (const e of replaced) db.prepare("INSERT INTO proposal_replaced VALUES (?, ?)").run(e.from, e.to);
        const walk = db.prepare(`SELECT (${heldBack("t.id")}) FROM (SELECT ? AS id) t`).pluck();
        const inView = db.prepare("SELECT ? IN (SELECT rule_id FROM discard_original)").pluck();
        for (const id of IDS) expect(walk.get(id)).toBe(inView.get(id));
        db.close();
      }),
      { numRuns: 400 },
    );
  });

  it("reads the view behind a chain longer than its steps", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE standing_discard_rejection (original_rule_id TEXT); CREATE TABLE proposal_replaced (rule_id TEXT PRIMARY KEY, by_rule_id TEXT);");
    db.exec(view);
    db.prepare("INSERT INTO standing_discard_rejection VALUES ('r0')").run();
    for (let i = 0; i < BACK_STEPS + 3; i += 1) db.prepare("INSERT INTO proposal_replaced VALUES (?, ?)").run(`r${String(i)}`, `r${String(i + 1)}`);
    const walk = db.prepare(`SELECT (${heldBack("t.id")}) FROM (SELECT ? AS id) t`).pluck();
    expect(walk.get(`r${String(BACK_STEPS + 3)}`)).toBe(1);
    expect(walk.get("r11")).toBe(0);
    db.close();
  });
});
