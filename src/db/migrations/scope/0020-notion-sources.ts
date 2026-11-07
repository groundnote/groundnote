import type { Db } from "../../connection.js";
import type { Migration } from "../../migrate.js";

/**
 * Package `sources` (docs/memory/sources.md): `kind = 'notion'` on `source`, and `text_origin =
 * 'text-layer'` on both attachment tables, for the text of a PDF read from its own text layer. Each
 * table is rebuilt the way 0008 rebuilt `source`: its stored text is read from `sqlite_master` and
 * changed through `replaceOnce`, so a guard an earlier migration added survives and a changed text
 * aborts instead of being widened blindly.
 */

function replaceOnce(sql: string, needle: string, replacement: string, what: string): string {
  const parts = sql.split(needle);
  if (parts.length !== 2) throw new Error(`0020: ${what}: found ${String(parts.length - 1)} times, expected once`);
  return parts.join(replacement);
}

function storedTable(db: Db, name: string): string {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as { sql: string } | undefined;
  if (row === undefined) throw new Error(`0020: table ${name} is not in sqlite_master`);
  return row.sql;
}

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** The table by name: not a longer identifier (`source_id`), nor the literals `'source/…'` and `'source-immutable'`. */
function namesTable(table: string): RegExp {
  return new RegExp(`\\b${table}\\b(?![-/])`);
}

/**
 * Rebuilds `table` with one text of its definition replaced. Triggers on other tables that name it are
 * dropped and re-created around the rebuild, its own triggers and indexes come back after the copy, so
 * no guard fires on rows that are only moved. The copy stays in the main schema, because a temp table
 * could spill source text to a file outside the data directory.
 */
function rebuild(db: Db, table: string, needle: string, replacement: string): string {
  const ddl = replaceOnce(storedTable(db, table), needle, replacement, `definition of ${table}`);
  const columns = (db.prepare(`SELECT name FROM pragma_table_info(?) ORDER BY cid`).all(table) as { name: string }[]).map((c) => quoted(c.name)).join(", ");
  const attached = (
    db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('trigger','index') AND sql IS NOT NULL ORDER BY rowid").all(table) as { sql: string }[]
  ).map((row) => `${row.sql};`);
  const naming = (
    db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name <> ? ORDER BY rowid").all(table) as { name: string; sql: string }[]
  ).filter((row) => namesTable(table).test(row.sql));
  const copy = `${table}_rebuild`;
  const withoutRowid = /\)\s*WITHOUT\s+ROWID\s*$/i.test(ddl);
  const rowid = withoutRowid ? "" : "rowid AS rebuild_rowid, ";
  const target = withoutRowid ? columns : `rowid, ${columns}`;
  const fromCopy = withoutRowid ? columns : `rebuild_rowid, ${columns}`;
  return [
    ...naming.map((t) => `DROP TRIGGER ${quoted(t.name)};`),
    `CREATE TABLE ${copy} AS SELECT ${rowid}${columns} FROM ${table};`,
    `DROP TABLE ${table};`,
    `${ddl};`,
    `INSERT INTO ${table} (${target}) SELECT ${fromCopy} FROM ${copy}${withoutRowid ? "" : " ORDER BY rebuild_rowid"};`,
    `DROP TABLE ${copy};`,
    ...attached,
    ...naming.map((t) => `${t.sql};`),
  ].join("\n");
}

const TEXT_ORIGINS = "text_origin IN ('ocr','description','none')";
const TEXT_ORIGINS_WIDE = "text_origin IN ('ocr','description','none','text-layer')";

function build(db: Db): string {
  return [
    "PRAGMA defer_foreign_keys = ON;",
    rebuild(db, "source", "kind IN ('jamie','mail','manual','chat')", "kind IN ('jamie','mail','manual','chat','notion')"),
    rebuild(db, "source_attachment", TEXT_ORIGINS, TEXT_ORIGINS_WIDE),
    rebuild(db, "source_version_attachment", TEXT_ORIGINS, TEXT_ORIGINS_WIDE),
  ].join("\n");
}

export const migration: Migration = { version: 20, build, sql: "" };
