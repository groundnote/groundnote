import { copyFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { latestVersion, migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { ScopeLockedError, ScopeNotCreatedError, ScopeStore, type LockReason } from "../../src/db/scope-store.js";
import { jsonLogger } from "../../src/log.js";
import {
  closeStores,
  insert,
  jamieSource,
  openStores,
  ruleRow,
  tempDir,
  version,
  type Stores,
} from "../support/db.js";

const opened: Stores[] = [];

function stores(dataDir = tempDir(), configured?: readonly string[]): Stores {
  const s = openStores(dataDir, configured);
  opened.push(s);
  return s;
}

afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

function lockOf(s: Stores, scope: string): LockReason {
  try {
    s.scopes.open(scope);
  } catch (error) {
    if (error instanceof ScopeLockedError) return error.reason;
    throw error;
  }
  throw new Error(`expected ${scope} to be locked`);
}

function addVersion(s: Stores): void {
  const db = s.scopes.open("acme");
  insert(db, "source", jamieSource());
  insert(db, "rule", ruleRow(1));
  insert(db, "rule_version", version());
  s.scopes.recordWrite("acme");
}

describe("ScopeStore.create", () => {
  it("creates the file with meta and a backup_state row", () => {
    const s = stores();
    expect(s.scopes.create("acme")).toBe("created");
    expect(existsSync(s.scopes.path("acme"))).toBe(true);
    const db = s.scopes.open("acme");
    expect(db.prepare("SELECT scope, schema_version FROM meta").get()).toEqual({ scope: "acme", schema_version: latestVersion(scopeMigrations) });
    expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
    expect(s.ops.getBackupState("acme")?.versionCount).toBe(0);
  });

  it("answers exists and not-configured", () => {
    const s = stores();
    s.scopes.create("acme");
    expect(s.scopes.create("acme")).toBe("exists");
    expect(s.scopes.create("gamma")).toBe("not-configured");
  });

  it("does not recreate a scope whose file was lost", () => {
    const s = stores();
    s.scopes.create("acme");
    rmSync(s.scopes.path("acme"));
    expect(s.scopes.create("acme")).toBe("exists");
  });
});

describe("ScopeStore.open", () => {
  it("raises the remembered version count after a write", () => {
    const s = stores();
    s.scopes.create("acme");
    addVersion(s);
    expect(s.ops.getBackupState("acme")?.versionCount).toBe(1);
  });

  it("reports a configured scope that was never created", () => {
    const s = stores();
    expect(() => s.scopes.open("acme")).toThrow(ScopeNotCreatedError);
    expect(s.scopes.lockReason("acme")).toBeUndefined();
  });

  it("locks a scope that is not configured", () => {
    expect(lockOf(stores(), "gamma")).toBe("not-configured");
  });

  it("locks when meta.scope does not match the file name", () => {
    const dir = tempDir();
    const first = stores(dir);
    first.scopes.create("acme");
    first.scopes.close();
    copyFileSync(first.scopes.path("acme"), first.scopes.path("beta"));
    const s = stores(dir);
    expect(lockOf(s, "beta")).toBe("scope-mismatch");
    expect(s.logs.some((l) => l.includes('"event":"scope-locked"') && l.includes("scope-mismatch"))).toBe(true);
  });

  it("locks when the file has fewer versions than backup_state remembers, until restart", () => {
    const dir = tempDir();
    const empty = stores(tempDir());
    empty.scopes.create("acme");
    empty.scopes.close();

    const first = stores(dir);
    first.scopes.create("acme");
    addVersion(first);
    first.scopes.close();
    copyFileSync(empty.scopes.path("acme"), first.scopes.path("acme"));
    rmSync(`${first.scopes.path("acme")}-wal`, { force: true });
    rmSync(`${first.scopes.path("acme")}-shm`, { force: true });

    const s = stores(dir);
    expect(lockOf(s, "acme")).toBe("versions-missing");
    expect(lockOf(s, "acme")).toBe("versions-missing");
    expect(s.scopes.lockReason("acme")).toBe("versions-missing");
  });

  it("locks when the file of a created scope is missing", () => {
    const dir = tempDir();
    const first = stores(dir);
    first.scopes.create("acme");
    first.scopes.close();
    rmSync(first.scopes.path("acme"));
    expect(lockOf(stores(dir), "acme")).toBe("file-missing");
  });

  it("locks an unknown higher schema_version", () => {
    const dir = tempDir();
    const first = stores(dir);
    first.scopes.create("acme");
    first.scopes.close();
    const raw = new Database(first.scopes.path("acme"));
    raw.prepare("UPDATE meta SET schema_version = 99").run();
    raw.close();
    expect(lockOf(stores(dir), "acme")).toBe("schema-unknown");
  });

  it("locks a file that is not a database", () => {
    const dir = tempDir();
    const first = stores(dir);
    first.scopes.create("acme");
    first.scopes.close();
    rmSync(`${first.scopes.path("acme")}-wal`, { force: true });
    rmSync(`${first.scopes.path("acme")}-shm`, { force: true });
    writeFileSync(first.scopes.path("acme"), "x".repeat(4096));
    expect(lockOf(stores(dir), "acme")).toBe("quick-check-failed");
  });

  it("fails an open whose afterMigrate throws without locking the scope, and the next open succeeds (D411)", () => {
    const s = stores();
    expect(s.scopes.create("acme")).toBe("created");
    s.scopes.close();
    let calls = 0;
    const scopes = new ScopeStore({
      dataDir: s.dataDir,
      scopes: ["acme", "beta"],
      ops: s.ops,
      now: () => new Date(),
      log: jsonLogger(() => undefined),
      afterMigrate: () => {
        calls++;
        if (calls === 1) throw new Error("rehash failed");
      },
    });
    try {
      expect(() => scopes.open("acme")).toThrow("rehash failed");
      expect(scopes.lockReason("acme")).toBeUndefined();
      expect(schemaVersion(scopes.open("acme"))).toBe(latestVersion(scopeMigrations));
      expect(calls).toBe(2);
    } finally {
      scopes.close();
    }
  });

  it("warns about files of scopes that are not configured", () => {
    const dir = tempDir();
    const first = stores(dir, ["acme", "old"]);
    first.scopes.create("old");
    first.scopes.close();
    const s = stores(dir, ["acme"]);
    expect(s.scopes.warnUnknownFiles()).toEqual(["old"]);
    expect(s.logs.some((l) => l.includes("scope-file-ignored") && l.includes("old.sqlite"))).toBe(true);
    expect(existsSync(join(dir, "scopes", "old.sqlite"))).toBe(true);
  });
});

describe("scope migrations 0004 (approval), 0005 (vectors), 0006 (redaction), 0007 (structure adoption), 0008 (feeders) and 0009 (expiry)", () => {
  it("brings a fresh file and a file at schema 3 to the latest version", () => {
    // Phase 1 up to 11 without a gap; each package of phase 2 appends its own block, unused numbers allowed.
    const versions = scopeMigrations.map((m) => m.version);
    expect(versions.slice(0, 11)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(versions).toEqual([...new Set(versions)].sort((a, b) => a - b));
    const fresh = new Database(":memory:");
    migrate(fresh, scopeMigrations, (v) => fresh.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, '2026-11-06T00:00:00Z')").run(v));
    expect(schemaVersion(fresh)).toBe(latestVersion(scopeMigrations));
    expect(fresh.prepare("SELECT name FROM sqlite_master WHERE name = 'vec_rule'").get()).toEqual({ name: "vec_rule" });

    const old = new Database(":memory:");
    const upTo3 = scopeMigrations.filter((m) => m.version <= 3);
    migrate(old, upTo3, (v) => old.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, '2026-11-06T00:00:00Z')").run(v));
    expect(schemaVersion(old)).toBe(3);
    migrate(old, scopeMigrations, () => {
      throw new Error("meta exists");
    });
    expect(schemaVersion(old)).toBe(latestVersion(scopeMigrations));
    expect(old.prepare("SELECT name FROM sqlite_master WHERE name = 'vec_rule'").get()).toEqual({ name: "vec_rule" });
    expect(old.prepare("SELECT name FROM sqlite_master WHERE name = 'classification'").get()).toEqual({ name: "classification" });
  });
});
