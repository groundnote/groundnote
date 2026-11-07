import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { compact, openConnection, tryCompact, type Db } from "../../src/db/connection.js";
import { migrate, type Migration } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { LexicalIndex } from "../../src/search/lexical/index.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { closeStores, insert, NOW, openStores, tempDir } from "../support/db.js";

// Slice R1 of docs/redaction.md section 13: deleted index text must not survive in the bytes of the
// file or its WAL. All data is invented; the canary is a token no fixture holds otherwise.

const FTS5_TABLES = ["rule_fts", "rejected_fts", "lex_word", "lex_stem", "lex_tri", "entity_fts"] as const;

function canary(): string {
  return `qzxv${randomUUID().replaceAll("-", "")}`;
}

function createMeta(db: Db): (version: number) => void {
  return (version) => {
    insert(db, "meta", { singleton: 1, scope: "acme", schema_version: version, created_at: NOW.toISOString() });
  };
}

function freshFile(): string {
  return join(tempDir(), "acme.sqlite");
}

/** The real connection, with `secure_delete` as the control needs it. */
function connect(path: string, secureDelete: boolean): Db {
  const db = openConnection(path, { mustExist: false });
  if (!secureDelete) db.pragma("secure_delete = OFF");
  return db;
}

function holdsBytes(path: string, text: string): boolean {
  const needle = Buffer.from(text, "utf8");
  for (const file of [path, `${path}-wal`]) {
    if (existsSync(file) && readFileSync(file).includes(needle)) return true;
  }
  return false;
}

/**
 * `schema` "current" writes the lex tables through today's `LexicalIndex`; a file before 0013 has
 * their older four columns, so its rows are written as such.
 */
function indexStatement(db: Db, statement: string, schema: "current" | "before-0013" = "current"): void {
  const row = { rowid: 1, keywords: "", statement, relations: "", quote: "" };
  for (const table of ["rule_fts", "rejected_fts"]) {
    db.prepare(`DELETE FROM ${table} WHERE rowid = 1`).run();
    insert(db, table, row);
  }
  if (schema === "current") {
    LexicalIndex.open(db, DEFAULT_OPTIONS, () => []).upsert({ ...row, seq: 1, status: "proposed", validFrom: "2026-03-12", validUntil: null });
  } else {
    for (const table of ["lex_word", "lex_stem"]) {
      db.prepare(`DELETE FROM ${table} WHERE rowid = 1`).run();
      insert(db, table, row);
    }
    db.prepare("DELETE FROM lex_tri WHERE rowid = 1").run();
    insert(db, "lex_tri", { rowid: 1, body: statement });
  }
  db.prepare("DELETE FROM entity_fts WHERE rowid = 1").run();
  insert(db, "entity_fts", { rowid: 1, name: statement, aliases: "" });
}

/** A canary rule re-indexed to other text, then a checkpoint: what the contract scans. */
function reindexScenario(secureDelete: boolean): { path: string; word: string } {
  const path = freshFile();
  const word = canary();
  const db = connect(path, secureDelete);
  try {
    migrate(db, scopeMigrations, createMeta(db));
    indexStatement(db, `Ask ${word} before ordering.`);
    indexStatement(db, "Other text.");
    db.pragma("wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
  return { path, word };
}

describe("FTS5 secure delete (R1)", () => {
  it("every FTS5 table of a migrated file has the option in its _config", () => {
    const db = openConnection(":memory:", { mustExist: false });
    migrate(db, scopeMigrations, createMeta(db));
    for (const table of FTS5_TABLES) {
      expect(db.prepare(`SELECT v FROM ${table}_config WHERE k = 'secure-delete'`).get(), table).toEqual({ v: 1 });
    }
    db.close();
  });

  it("finds no canary after a re-index, and the control with secure_delete = 0 does", () => {
    const hardened = reindexScenario(true);
    expect(holdsBytes(hardened.path, hardened.word)).toBe(false);
    const control = reindexScenario(false);
    expect(holdsBytes(control.path, control.word)).toBe(true);
  });

  it("finds the canary while it is still indexed, so the scan sees live text", () => {
    const path = freshFile();
    const word = canary();
    const db = connect(path, true);
    migrate(db, scopeMigrations, createMeta(db));
    indexStatement(db, `Ask ${word} before ordering.`);
    expect(holdsBytes(path, word)).toBe(true);
    db.close();
  });

  it("an existing file with residue is clean after migrating to 6", () => {
    const path = freshFile();
    const word = canary();
    const upTo5 = scopeMigrations.filter((m) => m.version <= 5);
    const old = connect(path, false);
    migrate(old, upTo5, createMeta(old));
    indexStatement(old, `Ask ${word} before ordering.`, "before-0013");
    indexStatement(old, "Other text.", "before-0013");
    old.pragma("wal_checkpoint(TRUNCATE)");
    old.close();
    expect(holdsBytes(path, word)).toBe(true);

    const db = openConnection(path, { mustExist: true });
    migrate(db, scopeMigrations, () => {
      throw new Error("an existing scope file has no meta row");
    });
    db.close();
    expect(holdsBytes(path, word)).toBe(false);
  });

  it("ScopeStore compacts on create and leaves an empty WAL", () => {
    const stores = openStores(tempDir());
    stores.scopes.create("acme");
    const path = stores.scopes.path("acme");
    const size = existsSync(`${path}-wal`) ? readFileSync(`${path}-wal`).length : 0;
    expect(size).toBe(0);
    closeStores(stores);
  });
});

describe("afterCommit: vacuum", () => {
  const first: Migration = { version: 1, sql: "CREATE TABLE meta (singleton INTEGER PRIMARY KEY, scope TEXT, schema_version INTEGER, created_at TEXT);" };
  const steps: readonly Migration[] = [first, { version: 2, sql: "CREATE TABLE t (x);", afterCommit: "vacuum" }];

  it("runs once after the commit, and not for a failed migration", () => {
    const path = freshFile();
    const db = openConnection(path, { mustExist: false });
    const execSpy = vi.spyOn(db, "exec");
    migrate(db, steps, createMeta(db));
    expect(execSpy.mock.calls.filter(([sql]) => sql === "VACUUM")).toHaveLength(1);
    migrate(db, steps, createMeta(db));
    expect(execSpy.mock.calls.filter(([sql]) => sql === "VACUUM")).toHaveLength(1);
    db.close();

    const broken = openConnection(freshFile(), { mustExist: false });
    const brokenSpy = vi.spyOn(broken, "exec");
    const failing: readonly Migration[] = [first, { version: 2, sql: "CREATE TABLE nope (", afterCommit: "vacuum" }];
    expect(() => {
      migrate(broken, failing, createMeta(broken));
    }).toThrow();
    expect(brokenSpy.mock.calls.filter(([sql]) => sql === "VACUUM")).toHaveLength(0);
    broken.close();
  });

  it("a reader in the way is a report, not a failed open, and the migration stays committed", () => {
    const path = freshFile();
    const db = openConnection(path, { mustExist: false });
    db.pragma("busy_timeout = 0");
    migrate(db, [first], createMeta(db));
    const reader = new Database(path, { readonly: true });
    reader.pragma("busy_timeout = 0");
    const open = reader.prepare("SELECT * FROM meta").iterate();
    open.next();
    const reports: number[] = [];
    migrate(db, steps, createMeta(db), (version) => reports.push(version));
    expect(reports).toEqual([2]);
    expect(db.prepare("SELECT schema_version FROM meta").get()).toEqual({ schema_version: 2 });
    open.return?.();
    reader.close();
    db.close();
  });

  it("any other compact error still fails", () => {
    const db = openConnection(":memory:", { mustExist: false });
    migrate(db, [first], createMeta(db));
    vi.spyOn(db, "exec").mockImplementation((sql) => {
      if (sql === "VACUUM") throw new Database.SqliteError("disk full", "SQLITE_FULL");
      return db;
    });
    expect(() => {
      migrate(db, steps, createMeta(db));
    }).toThrow("disk full");
    db.close();
  });

  it("compact says not busy when nothing is in the way, and empties the WAL", () => {
    const path = freshFile();
    const db = openConnection(path, { mustExist: false });
    db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1);");
    expect(compact(db)).toEqual({ busy: false });
    expect(readFileSync(`${path}-wal`)).toHaveLength(0);
    db.close();
  });
});

describe("the busy family is busy, with its extended codes (docs/redaction.md 4.4)", () => {
  function failingVacuum(path: string, code: string): { db: Db; close(): void } {
    const db = openConnection(path, { mustExist: false });
    const exec = db.exec.bind(db);
    const spy = vi.spyOn(db, "exec").mockImplementation((sql: string) => {
      if (sql === "VACUUM") throw new Database.SqliteError("database is locked", code);
      return exec(sql);
    });
    return { db, close: () => { spy.mockRestore(); db.close(); } };
  }

  it("tryCompact stops before the VACUUM while a reader holds the checkpoint back", () => {
    const path = join(tempDir(), "reader.sqlite");
    const db = openConnection(path, { mustExist: false });
    db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1)");
    const reader = new Database(path);
    reader.exec("BEGIN");
    reader.prepare("SELECT x FROM t").get();
    db.exec("INSERT INTO t VALUES (2)");
    const exec = vi.spyOn(db, "exec");
    expect(tryCompact(db)).toBe(false);
    expect(exec.mock.calls.filter(([sql]) => sql === "VACUUM")).toEqual([]);
    reader.exec("COMMIT");
    reader.close();
    expect(tryCompact(db)).toBe(true);
    db.close();
  });

  it("tryCompact answers false for SQLITE_BUSY_SNAPSHOT and still throws another code", () => {
    const busy = failingVacuum(join(tempDir(), "a.sqlite"), "SQLITE_BUSY_SNAPSHOT");
    expect(tryCompact(busy.db)).toBe(false);
    busy.close();
    const full = failingVacuum(join(tempDir(), "b.sqlite"), "SQLITE_FULL");
    expect(() => tryCompact(full.db)).toThrow("database is locked");
    full.close();
  });

  it("a migration's compaction reports SQLITE_BUSY_SNAPSHOT as busy, not as a failed open", () => {
    const failing = failingVacuum(join(tempDir(), "c.sqlite"), "SQLITE_BUSY_SNAPSHOT");
    const { db } = failing;
    const busyAt: number[] = [];
    db.exec("CREATE TABLE meta (singleton INTEGER PRIMARY KEY, schema_version INTEGER NOT NULL)");
    const migration: Migration = { version: 1, sql: "CREATE TABLE t (a)", afterCommit: "vacuum" };
    migrate(db, [migration], (version) => {
      db.prepare("INSERT INTO meta (singleton, schema_version) VALUES (1, ?)").run(version);
    }, (version) => busyAt.push(version));
    expect(busyAt).toEqual([1]);
    failing.close();
  });
});
