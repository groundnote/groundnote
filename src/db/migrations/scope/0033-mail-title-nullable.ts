import type { Db } from "../../connection.js";
import type { Migration } from "../../migrate.js";

/**
 * A mail without a subject (G4, docs/feeders.md §6.1, D412): `title` may be NULL for a mail on `source`
 * and on `source_version`; every other kind keeps its title. Both tables are rebuilt the way 0020 did:
 * each stored text is read from `sqlite_master` and changed through `replaceOnce`, so a guard an earlier
 * migration added survives and a changed text aborts instead of being changed blindly. A redaction keeps
 * a NULL title NULL, as it does on `source` (`redaction-columns.ts`, `nullable`).
 */

const MARK = "'[redacted, see tombstone]'";

function replaceOnce(sql: string, needle: string, replacement: string, what: string): string {
  const parts = sql.split(needle);
  if (parts.length !== 2) throw new Error(`0033: ${what}: found ${String(parts.length - 1)} times, expected once`);
  return parts.join(replacement);
}

function storedSql(db: Db, type: "table" | "trigger", name: string): string {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = ? AND name = ?").get(type, name) as { sql: string } | undefined;
  if (row === undefined) throw new Error(`0033: ${type} ${name} is not in sqlite_master`);
  return row.sql;
}

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** The table by name: not a longer identifier (`source_id`), nor the literals `'source/…'` and `'source-immutable'`. */
function namesTable(table: string): RegExp {
  return new RegExp(`\\b${table}\\b(?![-/])`);
}

/** As in 0020: triggers on other tables that name it are dropped and re-created around the copy, its own come back after it. */
function rebuild(db: Db, table: string, needle: string, replacement: string): string {
  const ddl = replaceOnce(storedSql(db, "table", table), needle, replacement, `definition of ${table}`);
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

/** A trigger replaced by its patched text, after both rebuilds have put the stored one back. */
function patchTrigger(db: Db, name: string, needle: string, replacement: string): string {
  return `DROP TRIGGER ${name};\n${replaceOnce(storedSql(db, "trigger", name), needle, replacement, `trigger ${name}`)};`;
}

const SOURCE_TITLE = "CHECK (kind = 'manual' OR (title IS NOT NULL AND occurred_at GLOB '????-??-??T??:??:??*Z'))";
const SOURCE_TITLE_MAIL = "CHECK (kind = 'manual' OR occurred_at GLOB '????-??-??T??:??:??*Z'),\n  CHECK (kind IN ('manual','mail') OR title IS NOT NULL)";

function build(db: Db): string {
  return [
    "PRAGMA defer_foreign_keys = ON;",
    rebuild(db, "source", SOURCE_TITLE, SOURCE_TITLE_MAIL),
    rebuild(db, "source_version", "title TEXT NOT NULL,", "title TEXT,"),
    // The kind lives on `source`: only a mail's version may come without a title.
    patchTrigger(
      db,
      "source_version_guard",
      "<> (NEW.excerpt IS NOT NULL);",
      "<> (NEW.excerpt IS NOT NULL);\n  SELECT RAISE(ABORT, 'source-shape') WHERE NEW.title IS NULL AND (SELECT kind FROM source WHERE id = NEW.source_id) <> 'mail';",
    ),
    patchTrigger(db, "source_version_redaction_only", `NEW.title IS ${MARK}`, `NEW.title IS (CASE WHEN OLD.title IS NULL THEN NULL ELSE ${MARK} END)`),
    patchTrigger(db, "redaction_apply", `UPDATE source_version SET title = ${MARK},`, `UPDATE source_version SET title = CASE WHEN title IS NULL THEN NULL ELSE ${MARK} END,`),
  ].join("\n");
}

export const migration: Migration = { version: 33, build, sql: "" };
