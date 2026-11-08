import type { Db } from "../../connection.js";
import type { Migration } from "../../migrate.js";

/**
 * The heading path of a Notion segment (D402): `heading_path` on `source_segment` and
 * `source_version_segment`, a JSON array of 1 to 10 non-empty texts, NULL where no heading stands above
 * the segment and for every kind without headings. Both tables stay append-only: the redaction guards
 * and `redaction_apply` are read from `sqlite_master` and changed through `replaceOnce`, so a tombstone
 * clears the path with the speaker, and the column cannot be changed otherwise.
 */

function replaceOnce(sql: string, needle: string, replacement: string, what: string): string {
  const parts = sql.split(needle);
  if (parts.length !== 2) throw new Error(`0031: ${what}: found ${String(parts.length - 1)} times, expected once`);
  return parts.join(replacement);
}

function storedSql(db: Db, type: "trigger" | "view", name: string): string {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = ? AND name = ?").get(type, name) as { sql: string } | undefined;
  if (row === undefined) throw new Error(`0031: ${type} ${name} is not in sqlite_master`);
  return row.sql;
}

const MARK = "'[redacted, see tombstone]'";
const COLUMN =
  "heading_path TEXT CHECK (heading_path IS NULL OR (json_valid(heading_path) AND json_type(heading_path) = 'array' AND json_array_length(heading_path) BETWEEN 1 AND 10))";

/** Every element a non-empty text: a CHECK cannot look into the array, a trigger can. */
function elementGuard(table: string): string {
  return `CREATE TRIGGER ${table}_heading_path_text BEFORE INSERT ON ${table}
WHEN NEW.heading_path IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(NEW.heading_path) j WHERE j.type <> 'text' OR length(j.value) = 0 OR length(j.value) > 500)
BEGIN SELECT RAISE(ABORT, 'heading-path-invalid'); END;`;
}

function guard(db: Db, table: string): string {
  const name = `${table}_redaction_only`;
  const sql = replaceOnce(storedSql(db, "trigger", name), `NEW.text IS ${MARK})`, `NEW.text IS ${MARK} AND NEW.heading_path IS NULL)`, `end of ${name}`);
  return `DROP TRIGGER ${name};\n${sql};`;
}

function apply(db: Db): string {
  let sql = storedSql(db, "trigger", "redaction_apply");
  for (const table of ["source_segment", "source_version_segment"]) {
    const update = `UPDATE ${table} SET speaker = NULL, text = ${MARK} WHERE`;
    sql = replaceOnce(sql, update, update.replace(`text = ${MARK} WHERE`, `text = ${MARK}, heading_path = NULL WHERE`), `${table} update of redaction_apply`);
  }
  return `DROP TRIGGER redaction_apply;\n${sql};`;
}

function view(db: Db): string {
  const sql = storedSql(db, "view", "current_source_segment").replaceAll("x.speaker, x.text FROM", "x.speaker, x.text, x.heading_path FROM");
  if (sql.split("x.heading_path").length !== 3) throw new Error("0031: current_source_segment: expected two selects");
  return `DROP VIEW current_source_segment;\n${sql};`;
}

function build(db: Db): string {
  return [
    `ALTER TABLE source_segment ADD COLUMN ${COLUMN};`,
    `ALTER TABLE source_version_segment ADD COLUMN ${COLUMN};`,
    elementGuard("source_segment"),
    elementGuard("source_version_segment"),
    guard(db, "source_segment"),
    guard(db, "source_version_segment"),
    apply(db),
    view(db),
  ].join("\n");
}

export const migration: Migration = { version: 31, build, sql: "" };
