import type { Db } from "../../connection.js";
import type { Migration } from "../../migrate.js";
import { replaceOnce } from "./0008-feeders.js";

/**
 * Storage of the two grounds (architecture.md §17.3, §17.5, E-008 V6). `source_sighting` records in which folder of
 * which mailbox a feeder found a mail, and which version of the source carried exactly what it found: the signal of the
 * ground `operator-self` holds for that version only. Single writer `src/trust/sightings.ts`, append-only. `classification` gains `trust` (the ground that holds, only with outcome `auto`) and `trust_bases` (the
 * first failing id of each enabled ground), and its auto rule admits mode `manual` only with a `trust`; `decision.mode`
 * admits `manual`, and `decision_auto_guard` admits that only when the classification has a `trust`. No code writes
 * a `trust` yet (V7). Both tables are rebuilt the way 0038 rebuilt `link`: each stored text is read from `sqlite_master`
 * and changed through `replaceOnce`, every trigger and view of another table that names one of them is dropped and
 * created again around the copy, rows keep their `rowid`, `sqlite_sequence` keeps its value, and a count of each copy
 * against the new table aborts the migration before the copy is dropped.
 */

const TABLES = ["classification", "decision"] as const;
type Rebuilt = (typeof TABLES)[number];

function storedSql(db: Db, type: "table" | "trigger", name: string): string {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = ? AND name = ?").get(type, name) as { sql: string } | undefined;
  if (row === undefined) throw new Error(`0055: ${type} ${name} is not in sqlite_master`);
  return row.sql;
}

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** One of the two tables by name: not a longer identifier (`decision_id`, `structure_classification`). */
const NAMES_REBUILT = /(?<![\w"])"?(?:classification|decision)"?(?![\w-])/;

const CLASSIFICATION_LAST = "classified_at TEXT NOT NULL CHECK (classified_at GLOB '????-??-??T??:??:??*Z'),";
const CLASSIFICATION_TRUST = `${CLASSIFICATION_LAST}
  trust TEXT CHECK (trust IS NULL OR trust IN ('operator-self','two-sources')),
  trust_bases TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(trust_bases) AND json_type(trust_bases) = 'array'),`;
const AUTO_RULE = "AND mode <> 'manual' AND sender <> 'none')),";
const AUTO_RULE_TRUST = "AND (mode <> 'manual' OR trust IS NOT NULL) AND sender <> 'none')),\n  CHECK (trust IS NULL OR outcome = 'auto'),";
const DECISION_MODE = "mode TEXT CHECK (mode IS NULL OR mode IN ('autonomous','classified')),";
const DECISION_MODE_MANUAL = "mode TEXT CHECK (mode IS NULL OR mode IN ('autonomous','classified','manual')),";
const AUTO_GUARD_END = "AND n.said_at IS p.said_at AND n.speaker IS p.speaker);\nEND";
const AUTO_GUARD_MANUAL = `AND n.said_at IS p.said_at AND n.speaker IS p.speaker);
  SELECT RAISE(ABORT, 'auto-manual-without-trust') WHERE NEW.mode = 'manual' AND NOT EXISTS (SELECT 1 FROM classification c
    WHERE c.id = NEW.classification_id AND c.trust IS NOT NULL);
END`;

function ddlOf(db: Db, table: Rebuilt): string {
  const stored = storedSql(db, "table", table);
  if (table === "decision") return replaceOnce(stored, DECISION_MODE, DECISION_MODE_MANUAL, "mode of decision");
  return replaceOnce(replaceOnce(stored, CLASSIFICATION_LAST, CLASSIFICATION_TRUST, "last column of classification"), AUTO_RULE, AUTO_RULE_TRUST, "auto rule of classification");
}

function columnsOf(db: Db, table: Rebuilt): string {
  return (db.prepare("SELECT name FROM pragma_table_info(?) ORDER BY cid").all(table) as { name: string }[]).map((c) => quoted(c.name)).join(", ");
}

/** Indexes and triggers of the table itself; the auto guard comes back changed. */
function attachedOf(db: Db, table: Rebuilt): string[] {
  const rows = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('trigger','index') AND sql IS NOT NULL ORDER BY rowid")
    .all(table) as { name: string; sql: string }[];
  return rows.map((row) => (row.name === "decision_auto_guard" ? replaceOnce(row.sql, AUTO_GUARD_END, AUTO_GUARD_MANUAL, "end of decision_auto_guard") : row.sql));
}

/** Triggers of other tables and views that name either table: dropped before the copy, created again after it. */
function namingOf(db: Db): { type: string; name: string; sql: string }[] {
  const rows = db
    .prepare("SELECT type, name, sql FROM sqlite_master WHERE type IN ('trigger','view') AND tbl_name NOT IN ('classification','decision') AND sql IS NOT NULL ORDER BY rowid")
    .all() as { type: string; name: string; sql: string }[];
  return rows.filter((row) => NAMES_REBUILT.test(row.sql));
}

function sequenceOf(db: Db, table: Rebuilt): number | undefined {
  return db.prepare("SELECT seq FROM sqlite_sequence WHERE name = ?").pluck().get(table) as number | undefined;
}

function copy(db: Db, table: Rebuilt): { save: string; fill: string[]; sequence: string[] } {
  const columns = columnsOf(db, table);
  const seq = sequenceOf(db, table);
  return {
    save: `CREATE TABLE ${table}_rebuild AS SELECT rowid AS rebuild_rowid, ${columns} FROM ${table};`,
    fill: [
      `${ddlOf(db, table)};`,
      `INSERT INTO ${table} (rowid, ${columns}) SELECT rebuild_rowid, ${columns} FROM ${table}_rebuild ORDER BY rebuild_rowid;`,
      // A copy that lost a row aborts here, inside the migration's transaction, before the copy is gone.
      `CREATE TEMP TABLE ${table}_rebuild_count (missing INTEGER NOT NULL CHECK (missing = 0));`,
      `INSERT INTO ${table}_rebuild_count SELECT (SELECT count(*) FROM ${table}_rebuild) - (SELECT count(*) FROM ${table});`,
      `DROP TABLE ${table}_rebuild_count;`,
      `DROP TABLE ${table}_rebuild;`,
    ],
    sequence: seq === undefined ? [] : [`DELETE FROM sqlite_sequence WHERE name = '${table}';`, `INSERT INTO sqlite_sequence (name, seq) VALUES ('${table}', ${String(seq)});`],
  };
}

function build(db: Db): string {
  const naming = namingOf(db);
  const attached = TABLES.flatMap((table) => attachedOf(db, table));
  const [classification, decision] = [copy(db, "classification"), copy(db, "decision")];
  return [
    "PRAGMA defer_foreign_keys = ON;",
    ...naming.map((row) => `DROP ${row.type === "view" ? "VIEW" : "TRIGGER"} ${quoted(row.name)};`),
    classification.save,
    decision.save,
    "DROP TABLE decision;",
    "DROP TABLE classification;",
    ...classification.fill,
    ...decision.fill,
    ...classification.sequence,
    ...decision.sequence,
    ...attached.map((sql) => `${sql};`),
    ...naming.map((row) => `${row.sql};`),
  ].join("\n");
}

export const migration: Migration = {
  version: 55,
  build,
  sql: `
CREATE TABLE source_sighting (
  source_id TEXT NOT NULL REFERENCES source(id),
  source_version INTEGER NOT NULL CHECK (source_version >= 1),
  feeder TEXT NOT NULL CHECK (feeder GLOB 'feeder:*'),
  mailbox TEXT NOT NULL CHECK (length(mailbox) BETWEEN 3 AND 320 AND mailbox = lower(mailbox) AND instr(mailbox, '@') > 1),
  folder TEXT NOT NULL CHECK (folder IN ('sent','received')),
  first_seen_at TEXT NOT NULL CHECK (first_seen_at GLOB '????-??-??T??:??:??*Z'),
  PRIMARY KEY (source_id, source_version, feeder, mailbox, folder)) WITHOUT ROWID;
CREATE TRIGGER source_sighting_mail_only BEFORE INSERT ON source_sighting
WHEN (SELECT kind FROM source WHERE id = NEW.source_id) IS NOT 'mail'
BEGIN SELECT RAISE(ABORT, 'sighting-not-mail'); END;
CREATE TRIGGER source_sighting_no_update BEFORE UPDATE ON source_sighting BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER source_sighting_no_delete BEFORE DELETE ON source_sighting BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
