import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { latestVersion, migrate, MigrationGapError, schemaVersion, type Migration } from "../../src/db/migrate.js";
import { opsMigrations } from "../../src/db/migrations/ops/index.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { NOT_EXPORTED_TABLES, ordinaryTables, EXPORTED_TABLES } from "../../src/export/export.js";
import { compareExports } from "../../src/backup/compare.js";
import { openConnection } from "../../src/db/connection.js";
import { join } from "node:path";
import { OpsStore } from "../../src/db/ops-store.js";
import { ScopeLockedError } from "../../src/db/scope-store.js";
import { closeStores, NOW, openStores, tempDir } from "../support/db.js";

const AT = "2026-11-06T00:00:00Z";

function meta(db: Db): (version: number) => void {
  return (version) => {
    db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(version, AT);
  };
}

/** Migration n creates table tn; 1 also `meta`. */
function numbered(n: number, extra: Partial<Migration> = {}): Migration {
  const first = n === 1 ? "CREATE TABLE meta (singleton INTEGER PRIMARY KEY, scope TEXT, schema_version INTEGER, created_at TEXT);" : "";
  return { version: n, sql: `${first}CREATE TABLE t${String(n)} (a);`, ...extra };
}

const list = (...versions: number[]): Migration[] => versions.map((n) => numbered(n));
const tables = (db: Db): string[] => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
const ledger = (db: Db): number[] => (db.prepare("SELECT version FROM schema_applied ORDER BY version").all() as { version: number }[]).map((r) => r.version);

describe("migrate: build and the numbering gap", () => {
  it("runs from 5 to 8 across the gap and records every number", () => {
    const db = new Database(":memory:");
    migrate(db, list(1, 2, 3, 4, 5), meta(db));
    expect(schemaVersion(db)).toBe(5);
    migrate(db, list(1, 2, 3, 4, 5, 8), meta(db));
    expect(schemaVersion(db)).toBe(8);
    expect(ledger(db)).toEqual([1, 2, 3, 4, 5, 8]);
  });

  it("runs build before sql, in the transaction, on the schema the file really has", () => {
    const db = new Database(":memory:");
    const seen: string[][] = [];
    migrate(db, [numbered(1), numbered(2, {
      build: (d) => {
        seen.push(tables(d));
        return "CREATE TABLE from_build (a);";
      },
      sql: "INSERT INTO from_build VALUES (1);",
    })], meta(db));
    expect(seen[0]).toContain("t1");
    expect(seen[0]).not.toContain("from_build");
    expect(db.prepare("SELECT count(*) AS n FROM from_build").get()).toEqual({ n: 1 });
  });

  it("a throwing build rolls back: the file stays at its version, with no trace", () => {
    const db = new Database(":memory:");
    migrate(db, list(1, 5), meta(db));
    const before = tables(db);
    const throwing = numbered(8, {
      build: (d) => {
        d.exec("CREATE TABLE half_done (a);");
        throw new Error("0008: needle: found 0 times, expected once");
      },
    });
    expect(() => {
      migrate(db, [...list(1, 5), throwing], meta(db));
    }).toThrow("found 0 times");
    expect(schemaVersion(db)).toBe(5);
    expect(tables(db)).toEqual(before);
    expect(ledger(db)).toEqual([1, 5]);
  });

  it("a build whose text fails rolls back too", () => {
    const db = new Database(":memory:");
    migrate(db, list(1, 5), meta(db));
    expect(() => {
      migrate(db, [...list(1, 5), numbered(8, { build: () => "CREATE TABLE half_done (a); THIS IS NOT SQL;" })], meta(db));
    }).toThrow();
    expect(schemaVersion(db)).toBe(5);
    expect(tables(db)).not.toContain("half_done");
  });
});

describe("migrate: ledger of applied migrations", () => {
  it("stops with MigrationGapError on a migration below schema_version that never ran, and names it", () => {
    const db = new Database(":memory:");
    migrate(db, list(1, 2, 3, 4, 5, 8), meta(db));
    const before = tables(db);
    let error: unknown;
    try {
      migrate(db, list(1, 2, 3, 4, 5, 6, 8), meta(db));
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(MigrationGapError);
    expect((error as MigrationGapError).missing).toEqual([6]);
    expect((error as Error).message).toContain("6");
    expect(schemaVersion(db)).toBe(8);
    expect(tables(db)).toEqual(before);
  });

  it("names every missing number and does not run a higher pending one", () => {
    const db = new Database(":memory:");
    migrate(db, list(1, 5, 8), meta(db));
    expect(() => {
      migrate(db, list(1, 5, 6, 7, 8, 9), meta(db));
    }).toThrow(/6, 7/);
    expect(tables(db)).not.toContain("t9");
    expect(schemaVersion(db)).toBe(8);
  });

  it("counter-example: a fresh file and a sequence without a gap run", () => {
    const fresh = new Database(":memory:");
    migrate(fresh, list(1, 2, 3, 4, 5, 6, 8), meta(fresh));
    expect(ledger(fresh)).toEqual([1, 2, 3, 4, 5, 6, 8]);
    const stepwise = new Database(":memory:");
    migrate(stepwise, list(1, 2, 3, 4, 5), meta(stepwise));
    migrate(stepwise, list(1, 2, 3, 4, 5, 6), meta(stepwise));
    migrate(stepwise, list(1, 2, 3, 4, 5, 6, 8), meta(stepwise));
    expect(schemaVersion(stepwise)).toBe(8);
    migrate(stepwise, list(1, 2, 3, 4, 5, 6, 8), meta(stepwise));
    expect(ledger(stepwise)).toEqual([1, 2, 3, 4, 5, 6, 8]);
  });

  it("fills a missing ledger once from the known migrations up to schema_version, without a time", () => {
    const db = new Database(":memory:");
    migrate(db, list(1, 2, 3), meta(db));
    db.exec("DROP TABLE schema_applied");
    migrate(db, list(1, 2, 3, 4), meta(db));
    expect(db.prepare("SELECT version, applied_at IS NULL AS unknown FROM schema_applied ORDER BY version").all()).toEqual([
      { version: 1, unknown: 1 },
      { version: 2, unknown: 1 },
      { version: 3, unknown: 1 },
      { version: 4, unknown: 0 },
    ]);
    // Once only: a row removed afterwards is a gap, not a reason to fill again.
    db.exec("DELETE FROM schema_applied WHERE version = 2");
    expect(() => {
      migrate(db, list(1, 2, 3, 4), meta(db));
    }).toThrow(MigrationGapError);
  });

  it("ledger: the real lists fill and run, in a scope file and in ops", () => {
    const scope = new Database(":memory:");
    migrate(scope, scopeMigrations, meta(scope));
    expect(ledger(scope)).toEqual(scopeMigrations.map((m) => m.version));
    expect(schemaVersion(scope)).toBe(latestVersion(scopeMigrations));
    const dir = tempDir();
    const ops = OpsStore.open(dir, () => NOW);
    expect(ledger(ops.db)).toEqual(opsMigrations.map((m) => m.version));
    ops.close();
    OpsStore.open(dir, () => NOW).close();
  });

  /** Everything the schema holds, in a stable order: what two migration paths must agree on. */
  const schema = (db: Db): unknown[] => db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();

  it("a scope file: from empty and from a file at 0005 from before the ledger, with its rule kept, the same schema", () => {
    const empty = new Database(":memory:");
    migrate(empty, scopeMigrations, meta(empty));
    const old = new Database(":memory:");
    migrate(old, scopeMigrations.filter((m) => m.version <= 5), meta(old));
    old.exec("DROP TABLE schema_applied");
    expect(schemaVersion(old)).toBe(5);
    old.prepare("INSERT INTO rule (seq, id, created_at, created_by) VALUES (1, ?, ?, 'person:1')").run("acme-0001", AT);
    migrate(old, scopeMigrations, meta(old));
    expect(schemaVersion(old)).toBe(latestVersion(scopeMigrations));
    expect(ledger(old)).toEqual(scopeMigrations.map((m) => m.version));
    expect(schema(old)).toEqual(schema(empty));
    expect(old.prepare("SELECT id FROM rule").pluck().all()).toEqual(["acme-0001"]);
  });

  it.each([4, 5, 6])("ops.sqlite: from %i through the new migrations, the same schema as from empty", (from) => {
    const opsMeta = (db: Db) => (version: number): void => {
      db.prepare("INSERT INTO meta (singleton, schema_version, created_at) VALUES (1, ?, ?)").run(version, AT);
    };
    const dir = tempDir();
    const empty = OpsStore.open(dir, () => NOW);
    const expected = schema(empty.db);
    empty.close();
    const path = join(tempDir(), "ops.sqlite");
    const old = openConnection(path, { mustExist: false });
    migrate(old, opsMigrations.filter((m) => m.version <= from), opsMeta(old));
    old.exec("DROP TABLE schema_applied");
    old.close();
    const reopened = OpsStore.open(join(path, ".."), () => NOW);
    expect(ledger(reopened.db)).toEqual(opsMigrations.map((m) => m.version));
    expect(schema(reopened.db)).toEqual(expected);
    reopened.close();
  });

  it("a gap in the ops file stops the start with the named error", () => {
    const dir = tempDir();
    OpsStore.open(dir, () => NOW).close();
    const raw = openConnection(join(dir, "ops.sqlite"), { mustExist: true });
    raw.prepare("DELETE FROM schema_applied WHERE version = 2").run();
    raw.close();
    expect(() => OpsStore.open(dir, () => NOW)).toThrow(MigrationGapError);
  });

  it("a gap in a scope file locks that scope as schema-gap, and the others go on", () => {
    const stores = openStores(tempDir());
    stores.scopes.create("acme");
    stores.scopes.create("beta");
    const path = stores.scopes.path("acme");
    stores.scopes.close();
    const raw = openConnection(path, { mustExist: true });
    raw.prepare("DELETE FROM schema_applied WHERE version = 3").run();
    raw.close();
    expect(() => stores.scopes.open("acme")).toThrow(ScopeLockedError);
    expect(stores.scopes.lockReason("acme")).toBe("schema-gap");
    expect(stores.scopes.open("beta")).toBeDefined();
    closeStores(stores);
  });

  it("the ledger is listed as not exported, so the export and the backup comparison do not see it", () => {
    const stores = openStores(tempDir());
    stores.scopes.create("acme");
    const db = stores.scopes.open("acme");
    expect(ordinaryTables(db)).toContain("schema_applied");
    expect(NOT_EXPORTED_TABLES).toContain("schema_applied");
    expect(EXPORTED_TABLES).not.toContain("schema_applied");
    const path = stores.scopes.path("acme");
    expect(compareExports(path, path, "UTC", NOW).check.ok).toBe(true);
    closeStores(stores);
  });
});
