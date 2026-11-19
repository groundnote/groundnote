import type { Db } from "../../connection.js";
import type { Migration } from "../../migrate.js";
import { replaceOnce } from "./0008-feeders.js";

/**
 * The ground `two-sources` (architecture.md §17.4, E-008 V9, decision A of the coordinator 2026-11-19): two open proposals
 * of two sources with the same statement, independent of each other, confirm the older one and turn the newer one into
 * the evidence `source/<newer> corroborates rule/<older>`.
 *
 * `corroboration_check` keeps the independence verdict that carried an adoption, on the version the ground confirmed;
 * single writer `src/decision/policy/independence.ts`, append-only. `proposal_replaced` gains the cause `corroborated`:
 * its trigger admits it only for an open proposal whose source corroborates a confirmed head through an open link of
 * origin `deterministic`, with an `independent` verdict on the version that adoption confirmed. The table is rebuilt the
 * way 0055 rebuilt `classification`: its stored text read from `sqlite_master` and changed through `replaceOnce`, every
 * trigger and view of another table that names it dropped and created again around the copy, rows keeping their `rowid`,
 * and a count of the copy against the new table aborting the migration before the copy is dropped.
 */

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** The table by name, not a longer identifier (`proposal_replaced_expired`). */
const NAMES_REPLACED = /(?<![\w"])"?proposal_replaced"?(?![\w-])/;

const CAUSE = "cause TEXT NOT NULL CHECK (cause IN ('expired','source-version')),";
const CAUSE_CORROBORATED = "cause TEXT NOT NULL CHECK (cause IN ('expired','source-version','corroborated')),";

function storedTable(db: Db): string {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'proposal_replaced'").get() as { sql: string } | undefined;
  if (row === undefined) throw new Error("0065: table proposal_replaced is not in sqlite_master");
  return replaceOnce(row.sql, CAUSE, CAUSE_CORROBORATED, "cause of proposal_replaced");
}

function build(db: Db): string {
  const attached = db
    .prepare("SELECT sql FROM sqlite_master WHERE tbl_name = 'proposal_replaced' AND type IN ('trigger','index') AND sql IS NOT NULL ORDER BY rowid")
    .pluck()
    .all() as string[];
  const naming = (
    db
      .prepare("SELECT type, name, sql FROM sqlite_master WHERE type IN ('trigger','view') AND tbl_name <> 'proposal_replaced' AND sql IS NOT NULL ORDER BY rowid")
      .all() as { type: string; name: string; sql: string }[]
  ).filter((row) => NAMES_REPLACED.test(row.sql));
  const columns = (db.prepare("SELECT name FROM pragma_table_info('proposal_replaced') ORDER BY cid").all() as { name: string }[]).map((c) => quoted(c.name)).join(", ");
  return [
    "PRAGMA defer_foreign_keys = ON;",
    ...naming.map((row) => `DROP ${row.type === "view" ? "VIEW" : "TRIGGER"} ${quoted(row.name)};`),
    `CREATE TABLE proposal_replaced_rebuild AS SELECT rowid AS rebuild_rowid, ${columns} FROM proposal_replaced;`,
    "DROP TABLE proposal_replaced;",
    `${storedTable(db)};`,
    `INSERT INTO proposal_replaced (rowid, ${columns}) SELECT rebuild_rowid, ${columns} FROM proposal_replaced_rebuild ORDER BY rebuild_rowid;`,
    // A copy that lost a row aborts here, inside the migration's transaction, before the copy is gone.
    "CREATE TEMP TABLE proposal_replaced_rebuild_count (missing INTEGER NOT NULL CHECK (missing = 0));",
    "INSERT INTO proposal_replaced_rebuild_count SELECT (SELECT count(*) FROM proposal_replaced_rebuild) - (SELECT count(*) FROM proposal_replaced);",
    "DROP TABLE proposal_replaced_rebuild_count;",
    "DROP TABLE proposal_replaced_rebuild;",
    ...attached.map((sql) => `${sql};`),
    ...naming.map((row) => `${row.sql};`),
  ].join("\n");
}

export const migration: Migration = {
  version: 65,
  build,
  sql: `
CREATE TABLE corroboration_check (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id TEXT NOT NULL REFERENCES rule(id),
  version INTEGER NOT NULL CHECK (version >= 1),
  source_id TEXT NOT NULL REFERENCES source(id),
  verdict TEXT NOT NULL CHECK (verdict IN ('independent','dependent')),
  basis TEXT NOT NULL CHECK (basis GLOB 'indep-*' AND (verdict = 'independent') = (basis = 'indep-ok')),
  checked_at TEXT NOT NULL CHECK (checked_at GLOB '????-??-??T??:??:??*Z'),
  FOREIGN KEY (rule_id, version) REFERENCES rule_version(rule_id, version),
  UNIQUE (rule_id, version, source_id));
CREATE TRIGGER corroboration_check_no_update BEFORE UPDATE ON corroboration_check BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER corroboration_check_no_delete BEFORE DELETE ON corroboration_check BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TRIGGER proposal_replaced_corroborated BEFORE INSERT ON proposal_replaced
WHEN NEW.cause = 'corroborated' AND NOT (
  EXISTS (SELECT 1 FROM current_version c WHERE c.rule_id = NEW.rule_id AND c.version = NEW.version AND c.status = 'proposed')
  AND EXISTS (SELECT 1 FROM current_version h
                JOIN decision d ON d.rule_id = h.rule_id AND d.new_version = h.version
                JOIN corroboration_check k ON k.rule_id = d.rule_id AND k.version = d.version AND k.verdict = 'independent'
               WHERE h.rule_id = NEW.by_rule_id AND h.status = 'confirmed'
                 AND k.source_id = (SELECT q.source_id FROM current_version q WHERE q.rule_id = NEW.rule_id))
  AND EXISTS (SELECT 1 FROM link l WHERE l.type = 'corroborates' AND l.origin = 'deterministic' AND l.valid_to IS NULL
                AND l.to_ref = 'rule/' || NEW.by_rule_id
                AND l.from_ref = 'source/' || (SELECT q.source_id FROM current_version q WHERE q.rule_id = NEW.rule_id)))
BEGIN SELECT RAISE(ABORT, 'proposal-not-corroborated'); END;
`,
};
