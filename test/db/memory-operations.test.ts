import { afterEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { logAccess, OPERATION_RIGHT, type Caller, type Operation } from "../../src/auth/scope-check.js";
import { openConnection, type Db } from "../../src/db/connection.js";
import { migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { mcpCaller } from "../helpers/mcp-with.js";
import { closeStores, insert, NOW, openStores, tempDir, type Stores } from "../support/db.js";

const AT = "2026-03-12T10:00:00Z";
const OPERATIONS = Object.keys(OPERATION_RIGHT) as Operation[];
const NEW_OPERATIONS: readonly Operation[] = ["claim_extraction", "deliver_extraction", "report_handoff", "read_knowledge", "read_timeline", "read_open"];
const beforeOperations = scopeMigrations.filter((m) => m.version < 11);

type Row = Record<string, string | number | null>;

function open(): Db {
  const db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(db, beforeOperations, (v) => {
    db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, AT);
  });
  return db;
}

function toLatest(db: Db, migrations = scopeMigrations): void {
  migrate(db, migrations, () => {
    throw new Error("meta exists");
  });
}

function logged(id: string, overrides: Row = {}): Row {
  return { id, at: AT, grant_id: "service:1", channel: "api", operation: "read_rule", outcome: 200, cross_scope: 0, refs: "[]", ...overrides };
}

/** Real data at the last version before this migration: a search, a read, and feedback with a hole in its ids. */
function seed(db: Db): void {
  insert(db, "search_log", logged("search-1", { operation: "search", refs: '["rule/acme-0001@1"]', terms: '["lieferzeit"]', variants: "[]", stages: "{}", input_sha256: "a".repeat(64) }));
  insert(db, "search_log", logged("read-1", { channel: "mcp", cross_scope: 1 }));
  for (const [id, search_id, verdict] of [[3, "search-1", "relevant"], [7, "search-1", "missing"], [9, "read-1", "irrelevant"]] as const) {
    insert(db, "feedback", { id, search_id, ref: "rule/acme-0001@1", verdict, given_by: "person:1", given_at: AT });
  }
}

function rows(db: Db, table: string): Row[] {
  return db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all() as Row[];
}

/** Indexes and triggers: a dropped table takes its own along, without a word. */
function attached(db: Db, table: string): string[] {
  const found = db.prepare("SELECT type, name FROM sqlite_master WHERE tbl_name = ? AND type IN ('index','trigger') AND name NOT LIKE 'sqlite_autoindex_%' ORDER BY 1, 2").all(table) as { type: string; name: string }[];
  return found.map((r) => `${r.type} ${r.name}`);
}

describe("migration 0011", () => {
  it("is the version a new scope ends on", () => {
    const db = open();
    toLatest(db);
    expect(schemaVersion(db)).toBe(Math.max(...scopeMigrations.map((m) => m.version)));
    db.close();
  });

  it("keeps every row of the log and of the feedback, column by column", () => {
    const db = open();
    seed(db);
    const log = rows(db, "search_log");
    const feedback = rows(db, "feedback");
    toLatest(db);
    expect(rows(db, "search_log")).toEqual(log);
    expect(rows(db, "feedback")).toEqual(feedback);
    expect(feedback).toHaveLength(3);
    db.close();
  });

  it("keeps the references of the feedback: it still points at search_log, and a dangling one is refused", () => {
    const db = open();
    seed(db);
    toLatest(db);
    expect((db.pragma("foreign_key_list(feedback)") as { table: string; from: string; to: string }[]).map((r) => [r.table, r.from, r.to])).toEqual([["search_log", "search_id", "id"]]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(() => insert(db, "feedback", { search_id: "gone", ref: "rule/acme-0001@1", verdict: "relevant", given_by: "person:1", given_at: AT })).toThrow(/FOREIGN KEY/);
    db.close();
  });

  it("goes on counting the feedback ids after the highest one, also a deleted one", () => {
    const db = open();
    seed(db);
    db.prepare("DELETE FROM feedback WHERE id = 9").run();
    toLatest(db);
    const { lastInsertRowid } = insert(db, "feedback", { search_id: "read-1", ref: "rule/acme-0001@1", verdict: "relevant", given_by: "person:1", given_at: AT });
    expect(Number(lastInsertRowid)).toBe(10);
    db.close();
  });

  it("migrates an empty log", () => {
    const db = open();
    toLatest(db);
    expect(rows(db, "search_log")).toEqual([]);
    expect(rows(db, "feedback")).toEqual([]);
    expect(db.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
    db.close();
  });

  it.each(["search_log", "feedback"])("leaves the columns, indexes and triggers of %s as they were", (table) => {
    const db = open();
    const columns = db.pragma(`table_info(${table})`);
    const before = attached(db, table);
    // Through 0011 only: a later migration may index search_log on purpose (0052).
    toLatest(db, scopeMigrations.filter((m) => m.version <= 11));
    expect(db.pragma(`table_info(${table})`)).toEqual(columns);
    expect(attached(db, table)).toEqual(before);
    db.close();
  });

  it("names the operations nowhere any more, so a package adds one without a rebuild", () => {
    const db = open();
    toLatest(db);
    const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'search_log'").pluck().get() as string;
    expect(sql).not.toMatch(/operation IN/);
    db.close();
  });
});

describe("the check on search_log after 0011", () => {
  function latest(): Db {
    const db = open();
    toLatest(db);
    return db;
  }

  it.each(["", "Read_Rule", "read-rule", "read rule", "a".repeat(41), "read_rule'; --"])("refuses the operation %j", (operation) => {
    const db = latest();
    expect(() => insert(db, "search_log", logged("x", { operation }))).toThrow(/CHECK/);
    db.close();
  });

  it("takes an operation of exactly 40 characters", () => {
    const db = latest();
    expect(() => insert(db, "search_log", logged("x", { operation: "a".repeat(40) }))).not.toThrow();
    db.close();
  });

  it("still wants terms, variants and stages for a search", () => {
    const db = latest();
    expect(() => insert(db, "search_log", logged("x", { operation: "search" }))).toThrow(/CHECK/);
    expect(() => insert(db, "search_log", logged("y", { operation: "search", terms: "[]", variants: "[]" }))).toThrow(/CHECK/);
    db.close();
  });

  it("still refuses an unknown channel and refs that are no JSON", () => {
    const db = latest();
    expect(() => insert(db, "search_log", logged("x", { channel: "mail" }))).toThrow(/CHECK/);
    expect(() => insert(db, "search_log", logged("y", { refs: "kein json" }))).toThrow(/CHECK/);
    db.close();
  });
});

describe("logAccess", () => {
  const stores: Stores[] = [];
  afterEach(() => {
    for (const s of stores.splice(0)) closeStores(s);
  });

  function subject(): { caller: Caller; db: Db } {
    const s = openStores(tempDir());
    stores.push(s);
    const grant = s.ops.createGrant({ kind: "service", auth: "bearer", identity: "a".repeat(64), scopes: ["acme"], rights: ["read"], label: null });
    s.scopes.create("acme");
    return { caller: mcpCaller(grant), db: s.scopes.open("acme") };
  }

  it("the list holds the six new operations", () => {
    expect(OPERATIONS).toEqual(expect.arrayContaining([...NEW_OPERATIONS]));
  });

  it.each(OPERATIONS.filter((operation) => operation !== "search"))("writes %s without a CHECK error", (operation) => {
    const { caller, db } = subject();
    const id = logAccess([db], { caller, operation, outcome: 200, crossScope: false, refs: ["rule/acme-0001@1"], at: NOW });
    expect(db.prepare("SELECT operation, outcome, refs, terms FROM search_log WHERE id = ?").get(id)).toEqual({ operation, outcome: 200, refs: '["rule/acme-0001@1"]', terms: null });
  });

  it("writes search with what it needs", () => {
    const { caller, db } = subject();
    const search = { terms: ["lieferzeit"], variants: [], stages: {}, inputSha256: "c".repeat(64) };
    const id = logAccess([db], { caller, operation: "search", outcome: 200, crossScope: false, refs: [], at: NOW, search });
    expect(db.prepare("SELECT operation, terms, input_sha256 FROM search_log WHERE id = ?").get(id)).toEqual({ operation: "search", terms: '["lieferzeit"]', input_sha256: search.inputSha256 });
  });
});
