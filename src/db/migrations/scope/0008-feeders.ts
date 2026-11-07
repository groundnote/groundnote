import type { Db } from "../../connection.js";
import type { Migration } from "../../migrate.js";

/**
 * Feeders (docs/feeders.md §5): source versions, participants, source events, the per-grant lane,
 * `kind = 'chat'` on `source`, and the one transition that lets a refresh move a rule to `proposed`.
 * Every text this file does not own is read from `sqlite_master` and changed through `replaceOnce`,
 * so a guard added by an earlier migration survives and a changed text aborts instead of being
 * extended blindly.
 */

const REDACTED_TEXT = "[redacted, see tombstone]";

export type RedactionRule = "NULLIFY" | "MARK" | "EMPTY";

/** The form of redaction.md §3.2 (`RedactionTable`), which joins `REDACTION_COLUMNS` at integration (§3.6). */
export interface FeederRedactionTable {
  table: string;
  /** Every column of the table, `PRAGMA table_xinfo` order; absent `removedBy` is a frame column. */
  /** `nullable`, as in `RedactionColumn`: `MARK` and `EMPTY` keep a NULL, which `CHECK ((text_origin = 'none') = (text IS NULL))` needs. */
  columns: readonly { name: string; removedBy?: { source: RedactionRule }; nullable?: true }[];
  covers: { source: (target: string, row: string) => string };
}

const coversSource = { source: (target: string, row: string): string => `${target} = 'source/' || ${row}source_id` };

/** The five content tables of docs/feeders.md §5.6, all covered by a tombstone on their source. */
export const FEEDER_REDACTION_COLUMNS: readonly FeederRedactionTable[] = Object.freeze([
  {
    table: "source_version",
    covers: coversSource,
    columns: [
      { name: "source_id" }, { name: "version" }, { name: "title", removedBy: { source: "MARK" } }, { name: "occurred_at" },
      { name: "sender", removedBy: { source: "NULLIFY" } }, { name: "link", removedBy: { source: "NULLIFY" } },
      { name: "excerpt", removedBy: { source: "MARK" }, nullable: true }, { name: "fulltext_sha256", removedBy: { source: "EMPTY" } },
      { name: "changes" }, { name: "fetched_at" }, { name: "feeder" },
    ],
  },
  {
    table: "source_version_segment",
    covers: coversSource,
    columns: [
      { name: "source_id" }, { name: "version" }, { name: "n" }, { name: "start_s" },
      { name: "speaker", removedBy: { source: "NULLIFY" } }, { name: "text", removedBy: { source: "MARK" } },
    ],
  },
  {
    table: "source_version_attachment",
    covers: coversSource,
    columns: [
      { name: "source_id" }, { name: "version" }, { name: "n" }, { name: "filename", removedBy: { source: "MARK" } },
      { name: "media_type" }, { name: "size" }, { name: "external", removedBy: { source: "NULLIFY" } },
      { name: "text", removedBy: { source: "MARK" }, nullable: true }, { name: "text_origin" },
    ],
  },
  {
    table: "source_participant",
    covers: coversSource,
    columns: [
      { name: "source_id" }, { name: "version" }, { name: "n" }, { name: "name", removedBy: { source: "MARK" } },
      { name: "address", removedBy: { source: "NULLIFY" } },
    ],
  },
  {
    table: "source_lane",
    covers: coversSource,
    columns: [
      { name: "feeder" }, { name: "source_id" }, { name: "version" }, { name: "request_json", removedBy: { source: "MARK" } },
      { name: "fulltext_sha256", removedBy: { source: "EMPTY" } }, { name: "stored_at" },
    ],
  },
]);

const CONTENT_TABLES = FEEDER_REDACTION_COLUMNS.map((t) => t.table);
const PLAIN_TABLES = ["source_event", "rule_source_check"];

/** Aborts the migration unless the needle occurs exactly once (docs/feeders.md §5.2). */
export function replaceOnce(sql: string, needle: string, replacement: string, what: string): string {
  const parts = sql.split(needle);
  if (parts.length !== 2) throw new Error(`0008: ${what}: found ${String(parts.length - 1)} times, expected once`);
  return parts.join(replacement);
}

function storedSql(db: Db, type: "table" | "trigger", name: string): string {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = ? AND name = ?").get(type, name) as { sql: string } | undefined;
  if (row === undefined) throw new Error(`0008: ${type} ${name} is not in sqlite_master`);
  return row.sql;
}

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** The table `source` by name, not `source_id`, nor the literals `'source/…'` and `'source-immutable'`. */
const NAMES_SOURCE = /\bsource\b(?![-/])/;

/**
 * Triggers on other tables whose body names `source`, read from the file. Re-created around the
 * rebuild (redaction.md §3.6). The two this migration rewrites itself are not in this list.
 */
function triggersNamingSource(db: Db): { name: string; sql: string }[] {
  const rows = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name <> 'source' ORDER BY rowid")
    .all() as { name: string; sql: string }[];
  return rows.filter((row) => row.name !== "rule_version_transition" && row.name !== "redaction_apply" && NAMES_SOURCE.test(row.sql));
}

/**
 * Rebuilds `source` with the `kind` list widened. Not `CREATE _new`, copy, drop, rename: the rename
 * re-parses every trigger naming the table, and only an insert into the parent lowers the deferred
 * foreign-key counter the drop raised (measured, §5.2). `source_rebuild` stays in the main schema,
 * because a temp table could spill source text to a file outside the data directory.
 */
function rebuildSource(db: Db): string {
  const ddl = replaceOnce(
    storedSql(db, "table", "source"),
    "kind IN ('jamie','mail','manual')",
    "kind IN ('jamie','mail','manual','chat')",
    "kind list of source",
  );
  const columns = (db.prepare("SELECT name FROM pragma_table_info('source') ORDER BY cid").all() as { name: string }[])
    .map((c) => quoted(c.name))
    .join(", ");
  const attached = (
    db
      .prepare("SELECT sql FROM sqlite_master WHERE tbl_name = 'source' AND type IN ('trigger','index') AND sql IS NOT NULL ORDER BY rowid")
      .all() as { sql: string }[]
  ).map((row) => `${row.sql};`);
  const naming = triggersNamingSource(db);
  return [
    "PRAGMA defer_foreign_keys = ON;",
    ...naming.map((t) => `DROP TRIGGER ${quoted(t.name)};`),
    `CREATE TABLE source_rebuild AS SELECT rowid AS rebuild_rowid, ${columns} FROM source;`,
    "DROP TABLE source;",
    `${ddl};`,
    `INSERT INTO source (rowid, ${columns}) SELECT rebuild_rowid, ${columns} FROM source_rebuild ORDER BY rebuild_rowid;`,
    "DROP TABLE source_rebuild;",
    ...attached,
    ...naming.map((t) => `${t.sql};`),
  ].join("\n");
}

const REFRESH_MARKED = `(NEW.version > 1 AND NEW.status = 'proposed' AND NOT (NEW.reason GLOB 'source-refresh:*' AND NEW.changed_by GLOB 'feeder-refresh@*'
   AND (SELECT status FROM rule_version WHERE rule_id = NEW.rule_id ORDER BY version DESC LIMIT 1) IN ('confirmed','proposed')))`;

/** §5.5: the transition reachable only with both marks; the other two needles guard a changed trigger. */
function ruleTransition(db: Db): string {
  const stored = storedSql(db, "trigger", "rule_version_transition");
  for (const [needle, what] of [
    ["RAISE(ABORT, 'terminal-state')", "terminal-state raise of rule_version_transition"],
    ["(NEW.status = 'superseded' AND", "superseded clause of rule_version_transition"],
  ] as const) {
    replaceOnce(stored, needle, needle, what);
  }
  const replaced = replaceOnce(
    stored,
    "(NEW.version > 1 AND NEW.status = 'proposed')",
    REFRESH_MARKED,
    "proposed clause of rule_version_transition",
  );
  return `DROP TRIGGER rule_version_transition;\n${replaced};`;
}

const RULE_REFRESH_TRIGGER = `
CREATE TRIGGER rule_version_source_refresh BEFORE INSERT ON rule_version WHEN NEW.changed_by GLOB 'feeder-refresh@*' BEGIN
  SELECT RAISE(ABORT, 'invalid-transition') WHERE NEW.reason NOT GLOB 'source-refresh:*'
    OR NEW.status NOT IN ('confirmed','proposed') OR NEW.valid_until IS NOT NULL OR NEW.superseded_by IS NOT NULL;
  SELECT RAISE(ABORT, 'refresh-changed-content') WHERE NOT EXISTS (SELECT 1 FROM rule_version p
    WHERE p.rule_id = NEW.rule_id AND p.version = NEW.version - 1
      AND NEW.kind IS p.kind AND NEW.statement IS p.statement AND NEW.source_id IS p.source_id
      AND NEW.quote IS p.quote AND NEW.timestamp_s IS p.timestamp_s AND NEW.source_link IS p.source_link
      AND NEW.said_at IS p.said_at AND NEW.relations IS p.relations AND NEW.keywords IS p.keywords
      AND NEW.valid_from IS p.valid_from AND NEW.supersedes IS p.supersedes
      AND (
           (p.status = NEW.status AND p.status IN ('confirmed','proposed')
            AND NEW.speaker IS NOT p.speaker AND NEW.reason = 'source-refresh:speaker')
        OR (p.status = 'proposed' AND NEW.status = 'proposed' AND NEW.speaker IS p.speaker
            AND NEW.reason = 'source-refresh:reclassify')
        OR (p.status = 'confirmed' AND NEW.status = 'proposed' AND NEW.speaker IS p.speaker
            AND NEW.reason IN ('source-refresh:quote-lost','source-refresh:review','source-refresh:speaker-suspect'))));
END;`;

const TABLES = `
CREATE TABLE source_version (                  -- version >= 2; version 1 stays in source
  source_id TEXT NOT NULL REFERENCES source(id),
  version INTEGER NOT NULL CHECK (version >= 2),
  title TEXT NOT NULL, occurred_at TEXT NOT NULL CHECK (occurred_at GLOB '????-??-??T??:??:??*Z'),
  sender TEXT, link TEXT, excerpt TEXT,
  fulltext_sha256 TEXT NOT NULL,
  changes TEXT NOT NULL CHECK (json_valid(changes) AND json_type(changes) = 'array' AND json_array_length(changes) >= 1),
  fetched_at TEXT NOT NULL CHECK (fetched_at GLOB '????-??-??T??:??:??*Z'),
  feeder TEXT NOT NULL,
  PRIMARY KEY (source_id, version)) WITHOUT ROWID;
CREATE TRIGGER source_version_guard BEFORE INSERT ON source_version BEGIN
  SELECT RAISE(ABORT, 'version-gap') WHERE NEW.version <>
    1 + coalesce((SELECT max(version) FROM source_version WHERE source_id = NEW.source_id), 1);
  SELECT RAISE(ABORT, 'source-not-own') WHERE NEW.feeder IS NOT (SELECT feeder FROM source WHERE id = NEW.source_id);
  SELECT RAISE(ABORT, 'source-manual') WHERE (SELECT kind FROM source WHERE id = NEW.source_id) = 'manual';
  SELECT RAISE(ABORT, 'source-shape') WHERE ((SELECT kind FROM source WHERE id = NEW.source_id) = 'mail') <> (NEW.excerpt IS NOT NULL);
END;

CREATE TABLE source_version_segment (
  source_id TEXT NOT NULL, version INTEGER NOT NULL, n INTEGER NOT NULL CHECK (n >= 1),
  start_s INTEGER NOT NULL CHECK (start_s >= 0), speaker TEXT, text TEXT NOT NULL CHECK (length(text) > 0),
  PRIMARY KEY (source_id, version, n),
  FOREIGN KEY (source_id, version) REFERENCES source_version(source_id, version)) WITHOUT ROWID;

CREATE TABLE source_version_attachment (
  source_id TEXT NOT NULL, version INTEGER NOT NULL, n INTEGER NOT NULL CHECK (n >= 1),
  filename TEXT NOT NULL, media_type TEXT NOT NULL, size INTEGER CHECK (size IS NULL OR size >= 0),
  external TEXT, text TEXT, text_origin TEXT NOT NULL CHECK (text_origin IN ('ocr','description','none')),
  CHECK ((text_origin = 'none') = (text IS NULL)),
  PRIMARY KEY (source_id, version, n),
  FOREIGN KEY (source_id, version) REFERENCES source_version(source_id, version)) WITHOUT ROWID;
CREATE TRIGGER source_version_attachment_contiguous BEFORE INSERT ON source_version_attachment
WHEN NEW.n <> 1 + coalesce((SELECT max(n) FROM source_version_attachment WHERE source_id = NEW.source_id AND version = NEW.version), 0)
BEGIN SELECT RAISE(ABORT, 'attachment-gap'); END;

CREATE TABLE source_participant (              -- as delivered, sorted by name then address; version >= 1
  source_id TEXT NOT NULL REFERENCES source(id), version INTEGER NOT NULL CHECK (version >= 1),
  n INTEGER NOT NULL CHECK (n >= 1),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  address TEXT CHECK (address IS NULL OR (length(address) BETWEEN 3 AND 320 AND address = lower(address) AND instr(address, '@') > 1)),
  PRIMARY KEY (source_id, version, n)) WITHOUT ROWID;
CREATE TRIGGER source_participant_version BEFORE INSERT ON source_participant
WHEN NEW.version > 1 AND NOT EXISTS (SELECT 1 FROM source_version WHERE source_id = NEW.source_id AND version = NEW.version)
BEGIN SELECT RAISE(ABORT, 'version-gap'); END;

CREATE TABLE source_event (                    -- no content; shown on the exceptions page
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL REFERENCES source(id),
  kind TEXT NOT NULL CHECK (kind IN ('deleted-upstream','restored-upstream','foreign-copy','link-unresolved')),
  actor TEXT NOT NULL,                         -- feeder:<id> or the grant id; approval channel and process log only
  ref TEXT,                                    -- rule/<id> for link-unresolved
  at TEXT NOT NULL CHECK (at GLOB '????-??-??T??:??:??*Z'),
  CHECK ((kind = 'link-unresolved') = (ref IS NOT NULL)));
CREATE INDEX source_event_at ON source_event(at);

CREATE TABLE rule_source_check (               -- which source version a rule version rests on, and how it fared
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id TEXT NOT NULL, rule_version INTEGER NOT NULL,
  source_id TEXT NOT NULL REFERENCES source(id), source_version INTEGER NOT NULL CHECK (source_version >= 1),
  outcome TEXT NOT NULL CHECK (outcome IN ('proposed','quote-found','quote-lost','speaker-updated','speaker-suspect')),
  at TEXT NOT NULL CHECK (at GLOB '????-??-??T??:??:??*Z'),
  FOREIGN KEY (rule_id, rule_version) REFERENCES rule_version(rule_id, version),
  UNIQUE (rule_id, source_version));
CREATE TRIGGER rule_source_check_same_source BEFORE INSERT ON rule_source_check
WHEN NEW.source_id IS NOT (SELECT source_id FROM rule_version WHERE rule_id = NEW.rule_id AND version = NEW.rule_version)
BEGIN SELECT RAISE(ABORT, 'source-immutable'); END;

CREATE TABLE source_lane (                     -- a foreign grant's own copy of a known id; no reader in the knowledge path
  feeder TEXT NOT NULL, source_id TEXT NOT NULL REFERENCES source(id),
  version INTEGER NOT NULL CHECK (version >= 1),
  request_json TEXT NOT NULL, fulltext_sha256 TEXT NOT NULL,
  stored_at TEXT NOT NULL CHECK (stored_at GLOB '????-??-??T??:??:??*Z'),
  PRIMARY KEY (feeder, source_id, version)) WITHOUT ROWID;
CREATE TRIGGER source_lane_guard BEFORE INSERT ON source_lane BEGIN
  SELECT RAISE(ABORT, 'version-gap') WHERE NEW.version <>
    1 + coalesce((SELECT max(version) FROM source_lane WHERE feeder = NEW.feeder AND source_id = NEW.source_id), 0);
  SELECT RAISE(ABORT, 'source-own-lane') WHERE NEW.feeder IS (SELECT feeder FROM source WHERE id = NEW.source_id);
END;
`;

const REDACTED_LITERAL = `'${REDACTED_TEXT}'`;

interface Removed {
  name: string;
  rule: RedactionRule;
  nullable: boolean;
}

function ruleValue(rule: RedactionRule): string {
  if (rule === "NULLIFY") return "NULL";
  return rule === "MARK" ? REDACTED_LITERAL : "''";
}

/** As in `redactionSql` (redaction.md §3.6): only a nullable `MARK` or `EMPTY` needs a `CASE`, so a NULL stays NULL. */
function redactedValue({ rule, nullable }: Removed, column: string): string {
  return nullable && rule !== "NULLIFY" ? `CASE WHEN ${column} IS NULL THEN NULL ELSE ${ruleValue(rule)} END` : ruleValue(rule);
}

function removed(table: FeederRedactionTable): Removed[] {
  return table.columns.flatMap((c) => (c.removedBy === undefined ? [] : [{ name: c.name, rule: c.removedBy.source, nullable: c.nullable === true }]));
}

/** The `UPDATE`s that reach the versions and lanes of a redacted source, generated from the registry. */
function redactionUpdates(): string {
  return FEEDER_REDACTION_COLUMNS.map((table) => {
    const sets = removed(table).map((column) => `${column.name} = ${redactedValue(column, column.name)}`);
    return `UPDATE ${table.table} SET ${sets.join(", ")} WHERE ${table.covers.source("NEW.target", "")};`;
  }).join(" ");
}

/** redaction.md §3.3, rules 1–3 and §3.4 for one content table; the printed literals of `redactionSql` (§3.6). */
function redactionGuards(table: FeederRedactionTable): string {
  const frame = table.columns.filter((c) => c.removedBy === undefined).map((c) => `NEW.${c.name} IS OLD.${c.name}`);
  const content = removed(table).map((column) => {
    const value = redactedValue(column, `OLD.${column.name}`);
    return `NEW.${column.name} IS ${value.startsWith("CASE") ? `(${value})` : value}`;
  });
  const when = [...frame, `EXISTS (SELECT 1 FROM redaction_open WHERE ${table.covers.source("target", "OLD.")})`, ...content].join(" AND ");
  return `CREATE TRIGGER ${table.table}_redaction_only BEFORE UPDATE ON ${table.table} WHEN NOT (${when}) BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER ${table.table}_not_redacted BEFORE INSERT ON ${table.table} WHEN EXISTS (SELECT 1 FROM redaction WHERE ${table.covers.source("target", "NEW.")}) BEGIN SELECT RAISE(ABORT, 'redacted'); END;`;
}

const appendOnly = (table: string, operation: "UPDATE" | "DELETE"): string =>
  `CREATE TRIGGER ${table}_no_${operation.toLowerCase()} BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT, 'append-only'); END;`;

/** §5.6: after the backfill: the apply trigger gets the new tables, and the guards replace `_no_update`. */
function contentGuards(db: Db): string {
  const seal = "INSERT INTO redaction_seal (redaction_seq) VALUES (NEW.seq);";
  const apply = replaceOnce(storedSql(db, "trigger", "redaction_apply"), seal, `${redactionUpdates()} ${seal}`, "seal of redaction_apply");
  return [`DROP TRIGGER redaction_apply;\n${apply};`, ...FEEDER_REDACTION_COLUMNS.map(redactionGuards)].join("\n");
}

/**
 * Tables are here and not in `sql`, unlike the sketch in §5.2: the guards of §5.6 depend on the file
 * and need the tables to exist, and `build` runs before `sql`.
 */
function build(db: Db): string {
  return [
    rebuildSource(db),
    ruleTransition(db),
    RULE_REFRESH_TRIGGER,
    TABLES,
    contentGuards(db),
    ...PLAIN_TABLES.map((table) => appendOnly(table, "UPDATE")),
    ...[...CONTENT_TABLES, ...PLAIN_TABLES].map((table) => appendOnly(table, "DELETE")),
  ].join("\n");
}

export const migration: Migration = {
  version: 8,
  build,
  sql: `
CREATE VIEW current_source AS
SELECT s.id, s.kind, coalesce(v.version, 1) AS version,
  CASE WHEN v.version IS NULL THEN s.title ELSE v.title END AS title,
  CASE WHEN v.version IS NULL THEN s.occurred_at ELSE v.occurred_at END AS occurred_at,
  CASE WHEN v.version IS NULL THEN s.sender ELSE v.sender END AS sender,
  s.thread,
  CASE WHEN v.version IS NULL THEN s.link ELSE v.link END AS link,
  CASE WHEN v.version IS NULL THEN s.excerpt ELSE v.excerpt END AS excerpt,
  CASE WHEN v.version IS NULL THEN s.fulltext_sha256 ELSE v.fulltext_sha256 END AS fulltext_sha256,
  CASE WHEN v.version IS NULL THEN s.fetched_at ELSE v.fetched_at END AS fetched_at,
  s.feeder
FROM source s LEFT JOIN source_version v ON v.source_id = s.id
  AND v.version = (SELECT max(w.version) FROM source_version w WHERE w.source_id = s.id);

CREATE VIEW current_source_segment AS
SELECT x.source_id, x.n, x.start_s, x.speaker, x.text FROM source_segment x
WHERE NOT EXISTS (SELECT 1 FROM source_version v WHERE v.source_id = x.source_id)
UNION ALL
SELECT x.source_id, x.n, x.start_s, x.speaker, x.text FROM source_version_segment x
WHERE x.version = (SELECT max(v.version) FROM source_version v WHERE v.source_id = x.source_id);

CREATE VIEW current_source_attachment AS
SELECT x.source_id, x.n, x.filename, x.media_type, x.size, x.external, x.text, x.text_origin FROM source_attachment x
WHERE NOT EXISTS (SELECT 1 FROM source_version v WHERE v.source_id = x.source_id)
UNION ALL
SELECT x.source_id, x.n, x.filename, x.media_type, x.size, x.external, x.text, x.text_origin FROM source_version_attachment x
WHERE x.version = (SELECT max(v.version) FROM source_version v WHERE v.source_id = x.source_id);
`,
};
