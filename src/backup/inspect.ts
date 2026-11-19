import Database from "better-sqlite3";
import { openUntrusted, type Db } from "../db/connection.js";
import { copySchemaProblem } from "../db/copy-schema.js";
import { countVersions } from "../db/scope-store.js";
import { exportedTables } from "../export/export.js";

export interface Check {
  check: string;
  ok: boolean;
  detail?: string;
}

export interface Inspection {
  checks: Check[];
  /** Rows per exported table; empty when the file could not be read. */
  counts: Record<string, number>;
  /** Tables with an append-only DELETE trigger: their counts may only grow. */
  appendOnly: string[];
  /** What `backup_state.version_count` counts (invariant 7, D63); 0 when unreadable. */
  versions: number;
}

interface FtsProbeRow {
  seq: number;
  id: string;
  statement: string;
}

/**
 * Tables guarded by a `BEFORE DELETE … RAISE(ABORT, 'append-only')` trigger, read from the schema. Tables only, because
 * a count over a view runs it. The text of a trigger proves nothing in a file of unknown origin, so such a file passes
 * `copySchemaProblem` first.
 */
export function appendOnlyTables(db: Db): string[] {
  const rows = db
    .prepare(
      `SELECT t.tbl_name, t.sql FROM sqlite_master t JOIN sqlite_master o ON o.type = 'table' AND o.name = t.tbl_name
       WHERE t.type = 'trigger' AND t.sql IS NOT NULL`,
    )
    .all() as { tbl_name: string; sql: string }[];
  return [...new Set(rows.filter((r) => /before\s+delete/i.test(r.sql) && r.sql.includes("'append-only'")).map((r) => r.tbl_name))].sort();
}

/**
 * The sample query: the newest rule with a search row must be found by a word of its own
 * statement through `rule_fts`. A scope without searchable rules is named, not passed silently.
 */
function sampleQuery(db: Db): Check {
  const probe = db
    .prepare("SELECT r.seq, r.id, f.statement FROM rule_fts f JOIN rule r ON r.seq = f.rowid ORDER BY r.seq DESC LIMIT 1")
    .get() as FtsProbeRow | undefined;
  if (probe === undefined) return { check: "sample-query", ok: true, detail: "no searchable rule (skipped)" };
  const word = /[\p{L}\p{N}]{3,}/u.exec(probe.statement)?.[0];
  if (word === undefined) return { check: "sample-query", ok: false, detail: `${probe.id}: no word to search` };
  // Asked for the rule's own row: a window of hits comes in rowid order and loses the newest rule, the highest rowid, once
  // more rules than the window share the word (found 2026-11-19 on a scope that every backup then refused).
  const found = db.prepare("SELECT 1 FROM rule_fts WHERE rule_fts MATCH ? AND rowid = ?").get(`"${word}"`, probe.seq) !== undefined;
  return { check: "sample-query", ok: found, detail: `${probe.id}${found ? "" : " not found"}` };
}

/** The tombstones a copy holds, id and target; a copy older than the tombstone schema holds none. */
export function tombstonesOf(path: string): { id: string; target: string }[] {
  const db = openUntrusted(path);
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'redaction'").get() === undefined) return [];
    return db.prepare("SELECT id, target FROM redaction").all() as { id: string; target: string }[];
  } finally {
    db.close();
  }
}

/**
 * Integrity, identity and a search over one SQLite file that is not the live file (a restored
 * copy or a snapshot). Never throws for a broken file: every failure is a named check.
 */
export function inspectFile(path: string, scope: string): Inspection {
  const checks: Check[] = [];
  let db: Database.Database;
  try {
    db = openUntrusted(path);
  } catch (error) {
    checks.push({ check: "open", ok: false, detail: error instanceof Error ? error.message : String(error) });
    return { checks, counts: {}, appendOnly: [], versions: 0 };
  }
  try {
    const unexpected = copySchemaProblem(db);
    checks.push(unexpected === null ? { check: "schema-expected", ok: true } : { check: "schema-expected", ok: false, detail: unexpected });
    if (unexpected !== null) return { checks, counts: {}, appendOnly: [], versions: 0 };
    const integrity = db.pragma("integrity_check", { simple: true });
    checks.push({ check: "integrity", ok: integrity === "ok", ...(integrity === "ok" ? {} : { detail: String(integrity) }) });
    if (integrity !== "ok") return { checks, counts: {}, appendOnly: [], versions: 0 };
    const meta = db.prepare("SELECT scope FROM meta WHERE singleton = 1").get() as { scope: string } | undefined;
    checks.push({ check: "meta-scope", ok: meta?.scope === scope, detail: meta?.scope ?? "no meta row" });
    const counts: Record<string, number> = {};
    for (const table of exportedTables(db)) {
      counts[table] = (db.prepare(`SELECT count(*) AS n FROM "${table.replaceAll('"', '""')}"`).get() as { n: number }).n;
    }
    checks.push(sampleQuery(db));
    return { checks, counts, appendOnly: appendOnlyTables(db), versions: countVersions(db) };
  } catch (error) {
    if (!(error instanceof Database.SqliteError)) throw error;
    checks.push({ check: "read", ok: false, detail: error.code });
    return { checks, counts: {}, appendOnly: [], versions: 0 };
  } finally {
    db.close();
  }
}

export const UNREAD: Inspection = { checks: [], counts: {}, appendOnly: [], versions: 0 };

/** Every append-only count of `actual` is at least the one in `floor` (missing counts as 0). */
export function countsAtLeast(actual: Record<string, number>, floor: Record<string, number>, tables: readonly string[], name: string): Check {
  const short = tables.filter((t) => (actual[t] ?? 0) < (floor[t] ?? 0)).map((t) => `${t} ${String(actual[t] ?? 0)} < ${String(floor[t] ?? 0)}`);
  return short.length === 0 ? { check: name, ok: true } : { check: name, ok: false, detail: short.join(", ") };
}
