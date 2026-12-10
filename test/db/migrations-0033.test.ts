import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { latestVersion, migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { insert, jamieSource, ruleRow, tempDir, version } from "../support/db.js";

const AT = "2026-11-06T00:00:00Z";
const REPLACED = "SELECT * FROM proposal_replaced ORDER BY rule_id";
const TRIGGERS = "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('proposal_replaced', 'proposal_expiry', 'proposal_restore') ORDER BY name";

let db: Db;

/**
 * A file as version 32 left it: four proposals of one meeting, two of them expired and replaced by a new proposal of
 * the same quote (D393), one more expired and restored. Invented data.
 */
beforeEach(() => {
  db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(
    db,
    scopeMigrations.filter((m) => m.version <= 32),
    (v) => {
      db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, AT);
    },
  );
  insert(db, "source", jamieSource());
  for (const seq of [1, 2, 3, 4, 5]) {
    insert(db, "rule", ruleRow(seq));
    insert(db, "rule_version", version({ rule_id: `acme-000${String(seq)}` }));
  }
  insert(db, "proposal_expiry", { seq: 1, rule_id: "acme-0001", version: 1, expired_at: AT, ttl_days: 14 });
  insert(db, "proposal_expiry", { seq: 2, rule_id: "acme-0003", version: 1, expired_at: AT, ttl_days: 14 });
  insert(db, "proposal_expiry", { seq: 3, rule_id: "acme-0005", version: 1, expired_at: AT, ttl_days: 14 });
  insert(db, "proposal_restore", { expiry_seq: 3, restored_by: "person:1", restored_by_identity: "anna@example.org", restored_at: AT });
  insert(db, "proposal_replaced", { rule_id: "acme-0001", version: 1, by_rule_id: "acme-0002", replaced_at: AT });
  insert(db, "proposal_replaced", { rule_id: "acme-0003", version: 1, by_rule_id: "acme-0004", replaced_at: "2026-11-07T08:30:00Z" });
});
afterEach(() => {
  db.close();
});

function migrateAll(): void {
  migrate(db, scopeMigrations, () => {
    throw new Error("meta exists");
  });
}

describe("migration 0033 on a version-32 file with replaced proposals (D410)", () => {
  it("keeps every stored replacement as cause expired, without source version", () => {
    expect(schemaVersion(db)).toBe(32);
    const before = db.prepare(REPLACED).all() as Record<string, unknown>[];
    expect(before).toHaveLength(2);
    migrateAll();
    expect(schemaVersion(db)).toBe(latestVersion(scopeMigrations));
    expect(db.prepare(REPLACED).all()).toEqual(before.map((row) => ({ ...row, cause: "expired", source_version: null })));
    expect(db.prepare("SELECT rule_id FROM open_proposal ORDER BY rule_id").pluck().all()).toEqual(["acme-0002", "acme-0004", "acme-0005"]);
  });

  it("leaves foreign keys and integrity intact and every trigger in place", () => {
    const triggers = db.prepare(TRIGGERS).pluck().all() as string[];
    migrateAll();
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
    expect(db.prepare(TRIGGERS).pluck().all()).toEqual([...triggers, "proposal_replaced_corroborated", "proposal_replaced_source_version", "proposal_expiry_original", "proposal_replaced_original"].sort());
    const fk = db.prepare("SELECT \"from\", \"table\", \"to\" FROM pragma_foreign_key_list('proposal_replaced') ORDER BY \"from\"").all();
    expect(fk).toEqual([
      { from: "by_rule_id", table: "rule", to: "id" },
      { from: "rule_id", table: "rule", to: "id" },
    ]);
  });

  it("the rebuilt table still refuses what 0030 refused", () => {
    migrateAll();
    const replace = (ruleId: string, by: string | null) =>
      db.prepare("INSERT INTO proposal_replaced (rule_id, version, by_rule_id, cause, source_version, replaced_at) VALUES (?, 1, ?, 'expired', NULL, ?)").run(ruleId, by, AT);
    expect(() => db.prepare("UPDATE proposal_replaced SET replaced_at = ? WHERE rule_id = 'acme-0001'").run(AT)).toThrow(/append-only/);
    expect(() => db.prepare("DELETE FROM proposal_replaced WHERE rule_id = 'acme-0001'").run()).toThrow(/append-only/);
    expect(() => insert(db, "proposal_restore", { expiry_seq: 1, restored_by: "person:1", restored_by_identity: "anna@example.org", restored_at: AT })).toThrow(/proposal-replaced/);
    expect(() => replace("acme-0002", "acme-0004")).toThrow(/proposal-not-expired/);
    expect(() => insert(db, "proposal_expiry", { seq: 4, rule_id: "acme-0001", version: 1, expired_at: AT, ttl_days: 14 })).toThrow(/proposal-not-open/);
    insert(db, "proposal_expiry", { seq: 4, rule_id: "acme-0002", version: 1, expired_at: AT, ttl_days: 14 });
    expect(() => replace("acme-0002", "acme-9999")).toThrow(/FOREIGN KEY/);
    expect(() => replace("acme-0002", null)).toThrow(/CHECK/);
    replace("acme-0002", "acme-0005");
    expect(db.prepare("SELECT cause, by_rule_id FROM proposal_replaced WHERE rule_id = 'acme-0002'").get()).toEqual({ cause: "expired", by_rule_id: "acme-0005" });
  });
});
