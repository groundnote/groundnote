import type { Db } from "../../connection.js";
import type { Migration } from "../../migrate.js";

/**
 * V8 (architecture.md §17.4): an extraction entry may end `corroborated`, with the ref of the head it corroborates. The
 * CHECK of 0017 cannot be altered, so the table is rebuilt the way 0038 rebuilt `link`: its stored text is changed
 * through `replaceOnce`, the rows are copied unchanged, and a count of the copy against the new table aborts the
 * migration before the copy is dropped.
 */

function replaceOnce(sql: string, needle: string, replacement: string, what: string): string {
  const parts = sql.split(needle);
  if (parts.length !== 2) throw new Error(`0064: ${what}: found ${String(parts.length - 1)} times, expected once`);
  return parts.join(replacement);
}

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** The table by name: not a longer identifier. */
const NAMES_ENTRY = /\bextraction_entry\b/;

function build(db: Db): string {
  const stored = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'extraction_entry'").pluck().get() as string | undefined;
  if (stored === undefined) throw new Error("0064: table extraction_entry is not in sqlite_master");
  const outcomes = replaceOnce(stored, "outcome IN ('created','waiting','duplicate','refused','held')", "outcome IN ('created','waiting','duplicate','corroborated','refused','held')", "outcomes");
  const ddl = replaceOnce(outcomes, "CHECK ((outcome IN ('created','waiting','duplicate')) = (ref IS NOT NULL))", "CHECK ((outcome IN ('created','waiting','duplicate','corroborated')) = (ref IS NOT NULL))", "ref rule");
  const columns = (db.prepare("SELECT name FROM pragma_table_info('extraction_entry') ORDER BY cid").all() as { name: string }[]).map((c) => quoted(c.name)).join(", ");
  const attached = (
    db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = 'extraction_entry' AND type IN ('trigger','index') AND sql IS NOT NULL ORDER BY rowid").all() as { sql: string }[]
  ).map((row) => `${row.sql};`);
  const naming = (
    db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name <> 'extraction_entry' ORDER BY rowid").all() as { name: string; sql: string }[]
  ).filter((row) => NAMES_ENTRY.test(row.sql));
  return [
    "PRAGMA defer_foreign_keys = ON;",
    ...naming.map((t) => `DROP TRIGGER ${quoted(t.name)};`),
    `CREATE TABLE extraction_entry_rebuild AS SELECT ${columns} FROM extraction_entry;`,
    "DROP TABLE extraction_entry;",
    `${ddl};`,
    `INSERT INTO extraction_entry (${columns}) SELECT ${columns} FROM extraction_entry_rebuild;`,
    // A copy that lost a row aborts here, inside the migration's transaction, before the copy is gone.
    "CREATE TEMP TABLE extraction_entry_rebuild_count (missing INTEGER NOT NULL CHECK (missing = 0));",
    "INSERT INTO extraction_entry_rebuild_count SELECT (SELECT count(*) FROM extraction_entry_rebuild) - (SELECT count(*) FROM extraction_entry);",
    "DROP TABLE extraction_entry_rebuild_count;",
    "DROP TABLE extraction_entry_rebuild;",
    ...attached,
    ...naming.map((t) => `${t.sql};`),
  ].join("\n");
}

export const migration: Migration = { version: 64, build, sql: "" };
