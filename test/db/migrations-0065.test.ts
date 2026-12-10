import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { latestVersion, migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { insert, jamieSource, ruleRow, tempDir, version } from "../support/db.js";

const AT = "2026-11-19T00:00:00Z";
const REPLACED = "SELECT * FROM proposal_replaced ORDER BY rule_id";
const NAMING = "SELECT type, name FROM sqlite_master WHERE type IN ('trigger','view') AND (tbl_name = 'proposal_replaced' OR sql LIKE '%proposal_replaced%') ORDER BY type, name";

let db: Db;

/** A file as version 64 left it: proposals of one meeting, one of them expired and replaced (D393). Invented data. */
beforeEach(() => {
  db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(
    db,
    scopeMigrations.filter((m) => m.version <= 64),
    (v) => {
      db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, AT);
    },
  );
  insert(db, "source", jamieSource());
  for (const seq of [1, 2, 3]) {
    insert(db, "rule", ruleRow(seq));
    insert(db, "rule_version", version({ rule_id: `acme-000${String(seq)}` }));
  }
  insert(db, "proposal_expiry", { seq: 1, rule_id: "acme-0001", version: 1, expired_at: AT, ttl_days: 14 });
  insert(db, "proposal_replaced", { rule_id: "acme-0001", version: 1, by_rule_id: "acme-0002", cause: "expired", replaced_at: AT });
});
afterEach(() => {
  db.close();
});

function migrateAll(): void {
  migrate(db, scopeMigrations, () => {
    throw new Error("meta exists");
  });
}

describe("migration 0065 (E-008 V9, two-sources)", () => {
  it("keeps every replacement, every view and trigger that names the table, and adds the corroborated guard", () => {
    expect(schemaVersion(db)).toBe(64);
    const before = db.prepare(REPLACED).all();
    const naming = db.prepare(NAMING).all() as { type: string; name: string }[];
    migrateAll();
    expect(schemaVersion(db)).toBe(latestVersion(scopeMigrations));
    expect(db.prepare(REPLACED).all()).toEqual(before);
    // 0072 (D480) adds the original's guard on proposal_replaced and the view discard_original that reads it; 0073 the view
    // discard_person_asked, which carries a person's ask along it (P-10575); 0074 (A-8857) the guards of an original that
    // walk back along proposal_replaced instead of reading the view whole.
    const added = [
      { type: "trigger", name: "discard_policy_rejection_original" },
      { type: "trigger", name: "proposal_expiry_original" },
      { type: "trigger", name: "proposal_replaced_corroborated" },
      { type: "trigger", name: "proposal_replaced_original" },
      { type: "trigger", name: "standing_discard_rejection_decision" },
      { type: "view", name: "discard_original" },
      { type: "view", name: "discard_person_asked" },
    ];
    expect(db.prepare(NAMING).all()).toEqual([...naming, ...added].sort((a, b) => `${a.type}${a.name}`.localeCompare(`${b.type}${b.name}`)));
    expect(db.prepare("SELECT rule_id FROM open_proposal ORDER BY rule_id").pluck().all()).toEqual(["acme-0002", "acme-0003"]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
  });

  it("admits corroborated only for an absorbed proposal: a confirmed head, an independent verdict and an open link", () => {
    migrateAll();
    const corroborated = () =>
      db.prepare("INSERT INTO proposal_replaced (rule_id, version, by_rule_id, cause, source_version, replaced_at) VALUES ('acme-0003', 1, 'acme-0002', 'corroborated', NULL, ?)").run(AT);
    expect(corroborated).toThrow(/proposal-not-corroborated/);
    expect(() =>
      db.prepare("INSERT INTO proposal_replaced (rule_id, version, by_rule_id, cause, source_version, replaced_at) VALUES ('acme-0003', 1, NULL, 'corroborated', NULL, ?)").run(AT),
    ).toThrow(/proposal-not-corroborated/);
    expect(() => db.prepare("INSERT INTO proposal_replaced (rule_id, version, by_rule_id, cause, source_version, replaced_at) VALUES ('acme-0003', 1, 'acme-0002', 'other', NULL, ?)").run(AT)).toThrow(/CHECK/);
    expect(() => db.prepare("UPDATE proposal_replaced SET replaced_at = ? WHERE rule_id = 'acme-0001'").run(AT)).toThrow(/append-only/);
  });

  it("corroboration_check is append-only, one verdict per head version and source, ok only when independent", () => {
    migrateAll();
    const source = (jamieSource() as { id: string }).id;
    const check = (verdict: string, basis: string, ruleVersion = 1) =>
      db.prepare("INSERT INTO corroboration_check (rule_id, version, source_id, verdict, basis, checked_at) VALUES ('acme-0002', ?, ?, ?, ?, ?)").run(ruleVersion, source, verdict, basis, AT);
    expect(() => check("independent", "indep-copy")).toThrow(/CHECK/);
    expect(() => check("dependent", "indep-ok")).toThrow(/CHECK/);
    expect(() => check("independent", "ok")).toThrow(/CHECK/);
    expect(() => check("independent", "indep-ok", 7)).toThrow(/FOREIGN KEY/);
    check("independent", "indep-ok");
    expect(() => check("dependent", "indep-copy")).toThrow(/UNIQUE/);
    expect(() => db.prepare("UPDATE corroboration_check SET basis = 'indep-copy'").run()).toThrow(/append-only/);
    expect(() => db.prepare("DELETE FROM corroboration_check").run()).toThrow(/append-only/);
  });
});
