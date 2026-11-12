import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunResult } from "better-sqlite3";
import type { Db } from "../../src/db/connection.js";
import { OpsStore } from "../../src/db/ops-store.js";
import { ScopeStore } from "../../src/db/scope-store.js";
import { jsonLogger } from "../../src/log.js";

export const NOW = new Date("2026-11-05T12:00:00.000Z");

export function tempDir(prefix = "groundnote-db-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export interface Stores {
  dataDir: string;
  ops: OpsStore;
  scopes: ScopeStore;
  logs: string[];
}

export function openStores(dataDir: string, configured: readonly string[] = ["acme", "beta"]): Stores {
  const logs: string[] = [];
  const now = (): Date => NOW;
  const ops = OpsStore.open(dataDir, now);
  const scopes = new ScopeStore({
    dataDir,
    scopes: configured,
    ops,
    now,
    log: jsonLogger((line) => logs.push(line), now),
  });
  return { dataDir, ops, scopes, logs };
}

export function closeStores(stores: Stores): void {
  stores.scopes.close();
  stores.ops.close();
}

type Row = Record<string, string | number | null>;

/** An insert prepared once for rows with the columns of `sample`, for loops of many rows. */
export function inserter(db: Db, table: string, sample: Row): (row: Row) => RunResult {
  const columns = Object.keys(sample);
  const statement = db.prepare(
    `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map((c) => `@${c}`).join(", ")})`,
  );
  return (row) => statement.run(row);
}

export function insert(db: Db, table: string, row: Row): RunResult {
  return inserter(db, table, row)(row);
}

export function jamieSource(overrides: Row = {}): Row {
  return {
    id: "jamie:m1",
    kind: "jamie",
    title: "Weekly",
    occurred_at: "2026-03-12T09:00:00Z",
    sender: null,
    thread: null,
    link: null,
    excerpt: null,
    fulltext_sha256: "a".repeat(64),
    fetched_at: "2026-03-12T10:00:00Z",
    feeder: "service:1",
    ...overrides,
  };
}

export function ruleRow(seq: number, scope = "acme"): Row {
  return {
    seq,
    id: `${scope}-${String(seq).padStart(4, "0")}`,
    created_at: "2026-03-12T10:00:00Z",
    created_by: "person:1",
  };
}

export function version(overrides: Row = {}): Row {
  return {
    rule_id: "acme-0001",
    version: 1,
    kind: "rule",
    statement: "Ask for the delivery time before ordering black hooks.",
    source_id: "jamie:m1",
    quote: "bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen",
    timestamp_s: 120,
    source_link: null,
    said_at: "2026-03-12T09:02:00Z",
    speaker: null,
    relations: JSON.stringify([{ kind: "product", name: "Haken RAL 9005", ref: null }]),
    keywords: JSON.stringify(["haken", "lieferzeit"]),
    valid_from: "2026-03-12",
    valid_until: null,
    supersedes: null,
    superseded_by: null,
    status: "proposed",
    reason: "proposed in test",
    changed_by: "person:1",
    changed_at: "2026-03-12T10:00:00Z",
    ...overrides,
  };
}

/** A created scope `acme` with source `jamie:m1` and rule `acme-0001` version 1 (proposed). */
export function seededScope(): { stores: Stores; db: Db } {
  const stores = openStores(tempDir());
  stores.scopes.create("acme");
  const db = stores.scopes.open("acme");
  insert(db, "source", jamieSource());
  insert(db, "rule", ruleRow(1));
  insert(db, "rule_version", version());
  return { stores, db };
}
