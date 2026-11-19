import { describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { migrate } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { insert, jamieSource } from "../support/db.js";

// Scope migration 0064: an extraction entry may end `corroborated` (architecture.md §17.4, E-008 V8). Invented data only.

const AT = "2026-11-19T09:00:00Z";

function migrated(through: number, db: Db = openConnection(":memory:", { mustExist: false })): Db {
  migrate(db, scopeMigrations.filter((m) => m.version <= through), (v) => {
    insert(db, "meta", { singleton: 1, scope: "acme", schema_version: v, created_at: AT });
  });
  return db;
}

const entry = (n: number, outcome: string, ref: string | null, code: string | null) => ({ job_id: "acme-j0001", n, kind: "note", outcome, ref, code, at: AT });

describe("migration 0064: extraction_entry corroborated", () => {
  it("keeps every row of 0063, admits corroborated with a ref, and keeps the ref and code rules", () => {
    const db = migrated(63);
    insert(db, "source", jamieSource());
    insert(db, "extraction_job", { seq: 1, id: "acme-j0001", source_id: "jamie:m1", source_version: 1, profile_hash: "a".repeat(64), state: "done", outcome: JSON.stringify({ state: "done", entries: 2 }), created_at: AT, updated_at: AT });
    insert(db, "extraction_entry", entry(1, "created", "rule/acme-0001@1", null));
    insert(db, "extraction_entry", entry(2, "refused", null, "quote-not-found"));
    expect(() => insert(db, "extraction_entry", entry(3, "corroborated", "rule/acme-0001@1", null))).toThrow(/CHECK/);
    const before = db.prepare("SELECT * FROM extraction_entry ORDER BY n").all();
    migrate(db, scopeMigrations.filter((m) => m.version <= 64), () => {
      throw new Error("meta exists");
    });
    expect(db.prepare("SELECT * FROM extraction_entry ORDER BY n").all()).toEqual(before);
    insert(db, "extraction_entry", entry(3, "corroborated", "rule/acme-0001@1", null));
    expect(() => insert(db, "extraction_entry", entry(4, "corroborated", null, null))).toThrow(/CHECK/);
    expect(() => insert(db, "extraction_entry", entry(5, "corroborated", "rule/acme-0001@1", "x"))).toThrow(/CHECK/);
    expect(() => insert(db, "extraction_entry", { ...entry(6, "created", "rule/acme-0001@1", null), job_id: "acme-j9999" })).toThrow(/FOREIGN KEY/);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});
