import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { latestVersion, migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { hasOpenBatches } from "../../src/extraction/batch.js";
import { insert, tempDir } from "../support/db.js";

const AT = "2026-11-10T00:00:00Z";
let db: Db;

/** A file as version 38 left it, with one open and one deleted batch. Invented data. */
beforeEach(() => {
  db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(
    db,
    scopeMigrations.filter((m) => m.version <= 38),
    (v) => {
      db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, AT);
    },
  );
  insert(db, "extraction_batch", { id: "b1", provider_id: "msgbatch_1", state: "in_progress", requests: 2, reserved_usd: 0.5, submitted_at: AT });
  insert(db, "extraction_batch", { id: "b2", provider_id: "msgbatch_2", state: "deleted", requests: 1, reserved_usd: 0.25, submitted_at: AT, ended_at: AT });
});
afterEach(() => {
  db.close();
});

describe("migration 0039 on a version-38 file with batches (D415)", () => {
  it("starts every stored batch at no failure and keeps its other columns", () => {
    const before = db.prepare("SELECT * FROM extraction_batch ORDER BY id").all();
    migrate(db, scopeMigrations, () => {
      throw new Error("meta exists");
    });
    expect(schemaVersion(db)).toBe(latestVersion(scopeMigrations));
    const after = db.prepare("SELECT * FROM extraction_batch ORDER BY id").all() as Record<string, unknown>[];
    expect(after).toEqual((before as Record<string, unknown>[]).map((row) => ({ ...row, failures: 0, last_error: null })));
  });

  it("lets the start find an open batch in a file not yet migrated, which has no failures column", () => {
    expect(hasOpenBatches(db)).toBe(true);
  });

  it("refuses a negative count and an error above 100 characters", () => {
    migrate(db, scopeMigrations, () => {
      throw new Error("meta exists");
    });
    expect(() => db.prepare("UPDATE extraction_batch SET failures = -1 WHERE id = 'b1'").run()).toThrow(/CHECK constraint failed/);
    expect(() => db.prepare("UPDATE extraction_batch SET last_error = ? WHERE id = 'b1'").run("x".repeat(101))).toThrow(/CHECK constraint failed/);
    db.prepare("UPDATE extraction_batch SET failures = 60, last_error = 'SqliteError:SQLITE_CONSTRAINT_CHECK' WHERE id = 'b1'").run();
    expect(db.prepare("SELECT failures, last_error FROM extraction_batch WHERE id = 'b1'").get()).toEqual({ failures: 60, last_error: "SqliteError:SQLITE_CONSTRAINT_CHECK" });
  });
});
