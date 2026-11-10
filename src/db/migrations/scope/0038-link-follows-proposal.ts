import type { Db } from "../../connection.js";
import type { Migration } from "../../migrate.js";

/**
 * The links of a proposal (D416): `link` gains `follows_proposal`, 0 or 1 without a default, so every insert names it.
 * A link that follows a proposal is `proposed`, starts at a rule and has no confidence; every other link keeps the old
 * rule word for word (`proposed` ⇔ a confidence). The table is rebuilt the way 0035 did: each stored text is read from
 * `sqlite_master` and changed through `replaceOnce`, the triggers of other tables that name `link` are dropped and
 * created again around the copy, and the stored rows get 0. A count of the copy against the new table aborts the
 * migration before the copy is dropped. `link_update_guard` keeps the marker as it is, as the registry generates it.
 */

function replaceOnce(sql: string, needle: string, replacement: string, what: string): string {
  const parts = sql.split(needle);
  if (parts.length !== 2) throw new Error(`0038: ${what}: found ${String(parts.length - 1)} times, expected once`);
  return parts.join(replacement);
}

function storedSql(db: Db, type: "table" | "trigger", name: string): string {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = ? AND name = ?").get(type, name) as { sql: string } | undefined;
  if (row === undefined) throw new Error(`0038: ${type} ${name} is not in sqlite_master`);
  return row.sql;
}

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** The table by name: not a longer identifier (`link_id`), nor the literal `'link/…'`. */
const NAMES_LINK = /\blink\b(?![-/])/;

const OLD_RULE = "CHECK ((origin = 'proposed') = (confidence IS NOT NULL)),";
const NEW_RULE =
  "CHECK ((origin = 'proposed' AND follows_proposal = 0) = (confidence IS NOT NULL)),\n  CHECK (follows_proposal = 0 OR (origin = 'proposed' AND substr(from_ref, 1, 5) = 'rule/')),";
const LAST_COLUMN = "created_by TEXT NOT NULL,";
const MARKER = "created_by TEXT NOT NULL,\n  follows_proposal INTEGER NOT NULL CHECK (follows_proposal IN (0,1)),";

function rebuildLink(db: Db): string {
  const ddl = replaceOnce(replaceOnce(storedSql(db, "table", "link"), LAST_COLUMN, MARKER, "last column of link"), OLD_RULE, NEW_RULE, "rule of link");
  const columns = (db.prepare("SELECT name FROM pragma_table_info('link') ORDER BY cid").all() as { name: string }[]).map((c) => quoted(c.name)).join(", ");
  const attached = (
    db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = 'link' AND type IN ('trigger','index') AND sql IS NOT NULL ORDER BY rowid").all() as { sql: string }[]
  ).map((row) => `${row.sql};`);
  const naming = (
    db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name <> 'link' ORDER BY rowid").all() as { name: string; sql: string }[]
  ).filter((row) => NAMES_LINK.test(row.sql));
  return [
    ...naming.map((t) => `DROP TRIGGER ${quoted(t.name)};`),
    `CREATE TABLE link_rebuild AS SELECT rowid AS rebuild_rowid, ${columns} FROM link;`,
    "DROP TABLE link;",
    `${ddl};`,
    `INSERT INTO link (rowid, ${columns}, follows_proposal) SELECT rebuild_rowid, ${columns}, 0 FROM link_rebuild ORDER BY rebuild_rowid;`,
    // A copy that lost a row aborts here, inside the migration's transaction, before the copy is gone.
    "CREATE TEMP TABLE link_rebuild_count (missing INTEGER NOT NULL CHECK (missing = 0));",
    "INSERT INTO link_rebuild_count SELECT (SELECT count(*) FROM link_rebuild) - (SELECT count(*) FROM link);",
    "DROP TABLE link_rebuild_count;",
    "DROP TABLE link_rebuild;",
    ...attached,
    ...naming.map((t) => `${t.sql};`),
  ].join("\n");
}

function build(db: Db): string {
  const guard = storedSql(db, "trigger", "link_update_guard");
  const patched = replaceOnce(guard, "AND NEW.created_by IS OLD.created_by", "AND NEW.created_by IS OLD.created_by AND NEW.follows_proposal IS OLD.follows_proposal", "trigger link_update_guard");
  return ["PRAGMA defer_foreign_keys = ON;", rebuildLink(db), "DROP TRIGGER link_update_guard;", `${patched};`].join("\n");
}

export const migration: Migration = { version: 38, build, sql: "" };
