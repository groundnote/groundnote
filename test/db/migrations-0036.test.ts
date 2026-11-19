import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { latestVersion, migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { insert, jamieSource, tempDir } from "../support/db.js";

const AT = "2026-11-09T00:00:00Z";
const JOB = "acme-j0001";

let db: Db;

const usage = (extra: Record<string, unknown> = {}) => ({ job_id: JOB, month: "2026-11", input_tokens: 100, output_tokens: 5, cost_usd: 0.01, at: AT, ...extra });

/** A file as version 35 left it: one source, one finished job and its usage. Invented data. */
beforeEach(() => {
  db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(
    db,
    scopeMigrations.filter((m) => m.version <= 35),
    (v) => {
      db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, AT);
    },
  );
  insert(db, "source", jamieSource());
  insert(db, "extraction_job", {
    seq: 1,
    id: JOB,
    source_id: "jamie:m1",
    source_version: 1,
    profile_hash: "a".repeat(64),
    state: "done",
    outcome: JSON.stringify({ state: "done", entries: 1 }),
    created_at: AT,
    updated_at: AT,
  });
  insert(db, "extraction_usage", usage());
});
afterEach(() => {
  db.close();
});

function upgrade(): void {
  migrate(db, scopeMigrations, () => {
    throw new Error("meta exists");
  });
}

describe("migration 0036 on a version-35 file with usage", () => {
  it("keeps every usage row and leaves its cache split unknown", () => {
    upgrade();
    expect(schemaVersion(db)).toBe(latestVersion(scopeMigrations));
    expect(db.prepare("SELECT * FROM extraction_usage").all()).toEqual([
      // 0056 charges a row booked before it every token in full (D449).
      { id: 1, ...usage(), cache_read_input_tokens: null, cache_creation_input_tokens: null, charged_tokens: 105 },
    ]);
  });

  it("takes a cache split that is part of the input, and refuses one that is not", () => {
    upgrade();
    insert(db, "extraction_usage", usage({ cache_read_input_tokens: 60, cache_creation_input_tokens: 40 }));
    insert(db, "extraction_usage", usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }));
    expect(() => insert(db, "extraction_usage", usage({ cache_read_input_tokens: -1, cache_creation_input_tokens: 0 }))).toThrow(/CHECK/);
    expect(() => insert(db, "extraction_usage", usage({ cache_read_input_tokens: 61, cache_creation_input_tokens: 40 }))).toThrow(/CHECK/);
    expect(() => insert(db, "extraction_usage", usage({ cache_read_input_tokens: 101 }))).toThrow(/CHECK/);
  });

  it("keeps the table append-only", () => {
    upgrade();
    expect(() => db.prepare("UPDATE extraction_usage SET cache_read_input_tokens = 1").run()).toThrow("append-only");
  });
});
