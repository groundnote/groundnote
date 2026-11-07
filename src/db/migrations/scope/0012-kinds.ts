import type { Db } from "../../connection.js";
import type { Migration } from "../../migrate.js";

/**
 * The eight entry kinds (docs/memory.md §3). `rule_version` is rebuilt the way 0008 rebuilt `source`,
 * since only that widens a `CHECK` on `kind`. `details` and `reading` are frame-free content: a tombstone
 * clears them (registry `src/domain/kinds/redaction.ts`), so the guard and `redaction_apply` come back
 * here and the `CHECK` accepts `NULL`; only a live version must hold `details`, which a trigger keeps.
 * `proposal_wait` holds what `ProposalPort.settle` has yet to judge, `proposal_key` the duplicate key
 * of §2 as a hash: neither holds text, and both are deleted by a tombstone.
 */

const REQUIRED: Readonly<Record<string, readonly string[]>> = {
  fact: ["subject"],
  resolution: ["subjects", "decided_by", "rationale_state"],
  commitment: ["debtor", "due", "due_basis", "state"],
  question: ["state"],
  trait: ["person", "self_stated"],
  event: ["occurred", "precision"],
};

// JSON null is no value: `json_type` names it 'null', and a missing key gives SQL NULL, which a CHECK would let pass.
const required = Object.entries(REQUIRED)
  .map(([kind, fields]) => `(kind = '${kind}' AND ${fields.map((f) => `coalesce(json_type(details, '$.${f}'), 'null') <> 'null'`).join(" AND ")})`)
  .join(" OR ");

const DETAILS_CHECK = `CASE WHEN kind IN ('rule','note') THEN details IS NULL
  ELSE details IS NULL OR (json_valid(details) AND json_type(details) = 'object' AND (${required})) END`;
const READING_CHECK = "reading IS NULL OR (json_valid(reading) AND json_type(reading) = 'object')";

function replaceOnce(sql: string, needle: string, replacement: string, what: string): string {
  const parts = sql.split(needle);
  if (parts.length !== 2) throw new Error(`0012: ${what}: found ${String(parts.length - 1)} times, expected once`);
  return parts.join(replacement);
}

function storedSql(db: Db, type: "table" | "trigger", name: string): string {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = ? AND name = ?").get(type, name) as { sql: string } | undefined;
  if (row === undefined) throw new Error(`0012: ${type} ${name} is not in sqlite_master`);
  return row.sql;
}

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const NAMES_RULE_VERSION = /\brule_version\b/;
/** Rewritten below instead of copied, each by its own step. */
const REWRITTEN = new Set(["redaction_apply", "decision_auto_guard"]);

function triggersNamingRuleVersion(db: Db): { name: string; sql: string }[] {
  const rows = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name <> 'rule_version' ORDER BY rowid")
    .all() as { name: string; sql: string }[];
  return rows.filter((row) => !REWRITTEN.has(row.name) && NAMES_RULE_VERSION.test(row.sql));
}

function viewsNamingRuleVersion(db: Db): { name: string; sql: string }[] {
  const rows = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'view' ORDER BY rowid").all() as { name: string; sql: string }[];
  return rows.filter((row) => NAMES_RULE_VERSION.test(row.sql));
}

const GUARD = "rule_version_redaction_only";
const REFRESH = "rule_version_source_refresh";

const RULE_REMOVAL_END = "NEW.reason IS '[redacted, see tombstone]') OR (EXISTS";
const SOURCE_REMOVAL_KEPT = "NEW.reason IS OLD.reason AND NEW.quote IS";
const SOURCE_REMOVAL_END = "NEW.speaker IS NULL))) BEGIN";

/** The generator's text for the registry with `details` and `reading`; the test compares the two. */
function redactionGuard(db: Db): string {
  let sql = storedSql(db, "trigger", GUARD);
  sql = replaceOnce(sql, RULE_REMOVAL_END, "NEW.reason IS '[redacted, see tombstone]' AND NEW.details IS NULL AND NEW.reading IS NULL) OR (EXISTS", "rule removal of the guard");
  sql = replaceOnce(sql, SOURCE_REMOVAL_KEPT, "NEW.reason IS OLD.reason AND NEW.reading IS OLD.reading AND NEW.quote IS", "source removal of the guard");
  return replaceOnce(sql, SOURCE_REMOVAL_END, "NEW.speaker IS NULL AND NEW.details IS NULL))) BEGIN", "end of the guard");
}

const RULE_UPDATE = "relations = '[]', keywords = '[]', reason = '[redacted, see tombstone]' WHERE NEW.target = 'rule/' || rule_id;";
const SOURCE_UPDATE = "UPDATE rule_version SET quote = '[redacted, see tombstone]', source_link = NULL, speaker = NULL WHERE NEW.target = 'source/' || source_id;";

function redactionApply(db: Db): string {
  const sql = replaceOnce(
    storedSql(db, "trigger", "redaction_apply"),
    RULE_UPDATE,
    "relations = '[]', keywords = '[]', reason = '[redacted, see tombstone]', details = NULL, reading = NULL WHERE NEW.target = 'rule/' || rule_id;",
    "rule update of redaction_apply",
  );
  return replaceOnce(sql, SOURCE_UPDATE, SOURCE_UPDATE.replace("speaker = NULL WHERE", "speaker = NULL, details = NULL WHERE"), "source update of redaction_apply");
}

function refreshTrigger(db: Db): string {
  return replaceOnce(storedSql(db, "trigger", REFRESH), "AND NEW.kind IS p.kind AND", "AND NEW.kind IS p.kind AND NEW.details IS p.details AND NEW.reading IS p.reading AND", "content clause of the refresh trigger");
}

function autoGuard(db: Db): string {
  return replaceOnce(storedSql(db, "trigger", "decision_auto_guard"), "AND n.kind IS p.kind AND", "AND n.kind IS p.kind AND n.details IS p.details AND n.reading IS p.reading AND", "content clause of the auto guard");
}

function rebuild(db: Db): string {
  const ddl = replaceOnce(storedSql(db, "table", "rule_version"), "kind IN ('rule','note')", "kind IN ('rule','note','fact','resolution','commitment','question','trait','event')", "kind list of rule_version");
  const columns = (db.prepare("SELECT name FROM pragma_table_info('rule_version') ORDER BY cid").all() as { name: string }[]).map((c) => quoted(c.name)).join(", ");
  const attached = (
    db
      .prepare("SELECT name, sql FROM sqlite_master WHERE tbl_name = 'rule_version' AND type IN ('trigger','index') AND sql IS NOT NULL ORDER BY rowid")
      .all() as { name: string; sql: string }[]
  ).filter((row) => row.name !== GUARD && row.name !== REFRESH);
  const triggers = triggersNamingRuleVersion(db);
  const views = viewsNamingRuleVersion(db);
  const guard = redactionGuard(db);
  const refresh = refreshTrigger(db);
  const auto = autoGuard(db);
  const apply = redactionApply(db);
  return [
    "PRAGMA defer_foreign_keys = ON;",
    ...views.map((v) => `DROP VIEW ${quoted(v.name)};`),
    ...triggers.map((t) => `DROP TRIGGER ${quoted(t.name)};`),
    "DROP TRIGGER redaction_apply;",
    "DROP TRIGGER decision_auto_guard;",
    `CREATE TABLE rule_version_rebuild AS SELECT rowid AS rebuild_rowid, ${columns} FROM rule_version;`,
    "DROP TABLE rule_version;",
    `${ddl};`,
    `ALTER TABLE rule_version ADD COLUMN details TEXT CHECK (${DETAILS_CHECK});`,
    `ALTER TABLE rule_version ADD COLUMN reading TEXT CHECK (${READING_CHECK});`,
    `INSERT INTO rule_version (rowid, ${columns}) SELECT rebuild_rowid, ${columns} FROM rule_version_rebuild ORDER BY rebuild_rowid;`,
    "DROP TABLE rule_version_rebuild;",
    ...attached.map((row) => `${row.sql};`),
    `${guard};`,
    `${refresh};`,
    ...views.map((v) => `${v.sql};`),
    ...triggers.map((t) => `${t.sql};`),
    `${apply};`,
    `${auto};`,
  ].join("\n");
}

export const migration: Migration = {
  version: 12,
  build: rebuild,
  sql: `
CREATE TRIGGER rule_version_details_required BEFORE INSERT ON rule_version
WHEN NEW.kind IN ('fact','resolution','commitment','question','trait','event') AND NEW.details IS NULL AND NEW.status IN ('proposed','confirmed')
BEGIN SELECT RAISE(ABORT, 'details-required'); END;

CREATE TABLE proposal_wait (
  rule_id TEXT PRIMARY KEY REFERENCES rule(id),
  can_read INTEGER NOT NULL CHECK (can_read IN (0,1)),
  since TEXT NOT NULL CHECK (since GLOB '????-??-??T??:??:??*Z')) WITHOUT ROWID;

CREATE TABLE proposal_key (
  source_id TEXT NOT NULL,
  quote_sha256 TEXT NOT NULL CHECK (length(quote_sha256) = 64),
  kind TEXT NOT NULL,
  rule_id TEXT NOT NULL REFERENCES rule(id),
  PRIMARY KEY (source_id, quote_sha256, kind)) WITHOUT ROWID;
CREATE INDEX proposal_key_rule ON proposal_key (rule_id);
`,
};
