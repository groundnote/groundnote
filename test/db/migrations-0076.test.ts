import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openConnection } from "../../src/db/connection.js";
import { migrate } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { NOW, tempDir } from "../support/db.js";

// Migration 0076 (P-10771): the walk from a rejection to its original reads `standing_discard_rejection` by `rule_id`, so
// it needs that index; without it each step read the whole journal. The reader's own plans: test/trust/fallen-originals.

describe("migration 0076", () => {
  const db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(db, scopeMigrations, (v) => {
    db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, NOW.toISOString());
  });

  it("indexes the rejected rule of the standing journal", () => {
    expect(db.prepare("SELECT schema_version FROM meta").pluck().get()).toBeGreaterThanOrEqual(76);
    expect(db.prepare("SELECT name FROM pragma_index_info('standing_discard_rejection_rule')").pluck().all()).toEqual(["rule_id"]);
  });

  it("reads a rejection by its rule through that index, not by a scan", () => {
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT original_rule_id FROM standing_discard_rejection WHERE rule_id = ? AND original_rule_id IS NOT NULL").all("x") as { detail: string }[];
    expect(plan.map((p) => p.detail)).toEqual(["SEARCH standing_discard_rejection USING INDEX standing_discard_rejection_rule (rule_id=?)"]);
  });
});
