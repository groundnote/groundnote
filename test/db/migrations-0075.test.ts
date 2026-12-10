import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openConnection } from "../../src/db/connection.js";
import { migrate } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { NOW, tempDir } from "../support/db.js";

// Migration 0075 (P-10703): the pair key of every version as an index. It keys nothing itself: the stock starts at mark 0
// and the first call keys it (`statement-keys.ts`); the call path proves that in standing-discard-intake.test.ts.

describe("migration 0075", () => {
  const db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(db, scopeMigrations, (v) => {
    db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, NOW.toISOString());
  });

  it("leaves the stock unkeyed at mark 0, so the first call keys every version written before it", () => {
    expect(db.prepare("SELECT count(*) FROM statement_key").pluck().get()).toBe(0);
    expect(db.prepare("SELECT through_rowid, key_version FROM statement_key_mark").all()).toEqual([{ through_rowid: 0, key_version: 0 }]);
    expect(() => db.prepare("INSERT INTO statement_key_mark (singleton, through_rowid, key_version) VALUES (2, 0, 1)").run()).toThrow(/CHECK/);
  });

  it("reads by the hash", () => {
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT rule_id FROM statement_key WHERE key_hash = ?").all("x") as { detail: string }[];
    expect(plan.map((p) => p.detail).join(" ")).toContain("statement_key_hash");
  });
});
