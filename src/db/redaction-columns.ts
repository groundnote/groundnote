/**
 * What a tombstone removes, per table and column (docs/redaction.md 3.2). The apply trigger and the
 * guards are generated from this registry; a migration stores the generated text as a literal and
 * imports nothing from here, and `test/db/redaction-schema.test.ts` compares the end state of all
 * migrations with this file. No imports, so `db/fts.ts` and tests may read it.
 */
export const REDACTED_TEXT = "[redacted, see tombstone]";
export const REDACTED_ADDRESS = "redacted@redacted.invalid";
export const REDACTED_RESULTS = '["[redacted, see tombstone]"]';

export type TargetKind = "rule" | "source" | "entity" | "link";
export type RedactionRule = "NULLIFY" | "MARK" | "EMPTY_ARRAY" | "EMPTY" | "ADDRESS" | "RESULTS";

/** Which tokens of a removed value the search-log scrub takes (docs/redaction.md 4.4): `name` from 3 characters, `text` from 4, `none` nothing. */
export type TokenClass = "name" | "text" | "none";

/** How the preview page names a removed value (docs/redaction.md 5.2). */
export type ContentField = "statement" | "quote" | "speaker" | "keyword" | "relation" | "title" | "sender" | "link" | "excerpt" | "segment" | "heading" | "attachment" | "name" | "alias" | "from" | "to" | "type" | "reason" | "evidence";

export interface RedactionColumn {
  name: string;
  /** Absent: frame column, never changed. Otherwise the rule per target kind that removes it. */
  removedBy?: Partial<Record<TargetKind, RedactionRule>>;
  /** Required with `removedBy`, the classification test says so; scrub tokens and preview lines come from here. */
  token?: TokenClass;
  /** Required unless `token` is `none`. */
  show?: ContentField;
  /** The value is a JSON array of objects, and this key holds the text; a JSON array of strings needs none. */
  jsonKey?: "name";
  /** A JSON array of strings that a rule other than `EMPTY_ARRAY` removes (`heading_path`, nulled). */
  jsonArray?: true;
  /** The column can hold `NULL`, so `MARK` and `EMPTY` must keep it. The test compares with `notnull`. */
  nullable?: true;
  /** A frame column only `otherUpdate` of the table may change; a redaction leaves it alone. */
  changedByOtherUpdate?: true;
}

export interface RedactionTable {
  table: string;
  /** Every column of the table, `PRAGMA table_xinfo` order. The test compares the names. */
  columns: readonly RedactionColumn[];
  /** Tombstone target of a row per kind; `row` is `OLD.`, `NEW.` or empty, `t` the tombstone's target expression. */
  covers: Partial<Record<TargetKind, (t: string, row: string) => string>>;
  /** Non-redaction update the table keeps, as SQL over OLD/NEW; the guard is then `<table>_update_guard`. */
  otherUpdate?: string;
  /** Verbatim body of `<table>_not_redacted` where "a tombstone covers the row" is not enough (rule_version, entity_version, link). */
  insertGuardBody?: string;
}

const coversSource =
  (column: string) =>
  (t: string, row: string): string =>
    `${t} = 'source/' || ${row}${column}`;

const coversRule = (t: string, row: string): string => `${t} = 'rule/' || ${row}rule_id`;

/** A review names `entity/<id>@<n>` or `link/<id>`, so a tombstone covers it exactly or up to the `@`. */
const coversReview = (t: string, row: string): string =>
  `(${row}target = ${t} OR substr(${row}target, 1, length(${t}) + 1) = ${t} || '@')`;

/** A move request is about three entities, and its reason can name any of them. */
const coversMoveRequest = (t: string, row: string): string =>
  `(${t} = 'entity/' || ${row}entity_id OR ${t} = 'entity/' || ${row}from_parent OR ${t} = 'entity/' || ${row}to_parent)`;

function frame(...names: readonly string[]): RedactionColumn[] {
  return names.map((name) => ({ name }));
}

const RULE_VERSION_NOT_REDACTED = `
  SELECT RAISE(ABORT, 'redacted') WHERE EXISTS (SELECT 1 FROM redaction WHERE target = 'rule/' || NEW.rule_id);
  SELECT RAISE(ABORT, 'redacted') WHERE NEW.status IN ('proposed','confirmed') AND EXISTS (SELECT 1 FROM redaction
    WHERE target = 'source/' || NEW.source_id OR target = 'rule/' || NEW.supersedes);
`;

const ENTITY_VERSION_NOT_REDACTED = `
  SELECT RAISE(ABORT, 'redacted') WHERE EXISTS (SELECT 1 FROM redaction WHERE target = 'entity/' || NEW.id);
  SELECT RAISE(ABORT, 'redacted') WHERE NEW.parent_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM redaction WHERE target = 'entity/' || NEW.parent_id)
    AND NEW.parent_id IS NOT (SELECT parent_id FROM entity_version WHERE id = NEW.id AND version = NEW.version - 1);
`;

const LINK_NOT_REDACTED = `
  SELECT RAISE(ABORT, 'redacted') WHERE EXISTS (SELECT 1 FROM redaction WHERE target IN (NEW.from_ref, NEW.to_ref));
  SELECT RAISE(ABORT, 'redacted') WHERE EXISTS (SELECT 1 FROM source_attachment a
    JOIN redaction x ON x.target = 'source/' || a.source_id
    WHERE 'attachment/' || a.source_id || '#' || a.n IN (NEW.from_ref, NEW.to_ref));
`;

export const REDACTION_COLUMNS: readonly RedactionTable[] = [
  {
    table: "source",
    covers: { source: coversSource("id") },
    columns: [
      { name: "id" },
      { name: "kind" },
      { name: "title", removedBy: { source: "MARK" }, nullable: true, token: "name", show: "title" },
      { name: "occurred_at" },
      { name: "sender", removedBy: { source: "NULLIFY" }, token: "name", show: "sender" },
      { name: "thread" },
      { name: "link", removedBy: { source: "NULLIFY" }, token: "text", show: "link" },
      { name: "excerpt", removedBy: { source: "MARK" }, nullable: true, token: "text", show: "excerpt" },
      { name: "fulltext_sha256", removedBy: { source: "EMPTY" }, nullable: true, token: "none" },
      { name: "fetched_at" },
      { name: "feeder" },
    ],
  },
  {
    table: "source_segment",
    covers: { source: coversSource("source_id") },
    columns: [
      ...frame("source_id", "n", "start_s"),
      { name: "speaker", removedBy: { source: "NULLIFY" }, token: "name", show: "speaker" },
      { name: "text", removedBy: { source: "MARK" }, token: "text", show: "segment" },
      { name: "heading_path", removedBy: { source: "NULLIFY" }, token: "name", show: "heading", jsonArray: true },
    ],
  },
  {
    table: "source_attachment",
    covers: { source: coversSource("source_id") },
    columns: [
      ...frame("source_id", "n"),
      { name: "filename", removedBy: { source: "MARK" }, token: "text", show: "attachment" },
      ...frame("media_type", "size"),
      { name: "external", removedBy: { source: "NULLIFY" }, token: "text", show: "attachment" },
      { name: "text", removedBy: { source: "MARK" }, nullable: true, token: "text", show: "attachment" },
      { name: "text_origin" },
    ],
  },
  {
    table: "source_auth",
    covers: { source: coversSource("source_id") },
    columns: [
      { name: "source_id" },
      { name: "from_address", removedBy: { source: "ADDRESS" }, token: "name", show: "sender" },
      { name: "authentication_results", removedBy: { source: "RESULTS" }, token: "none" },
    ],
  },
  {
    table: "rule_version",
    covers: { rule: coversRule, source: coversSource("source_id") },
    insertGuardBody: RULE_VERSION_NOT_REDACTED,
    columns: [
      ...frame("rule_id", "version", "kind"),
      { name: "statement", removedBy: { rule: "MARK" }, token: "text", show: "statement" },
      { name: "source_id" },
      { name: "quote", removedBy: { rule: "MARK", source: "MARK" }, token: "text", show: "quote" },
      { name: "timestamp_s" },
      { name: "source_link", removedBy: { rule: "NULLIFY", source: "NULLIFY" }, token: "text", show: "link" },
      { name: "said_at" },
      { name: "speaker", removedBy: { rule: "NULLIFY", source: "NULLIFY" }, token: "name", show: "speaker" },
      { name: "relations", removedBy: { rule: "EMPTY_ARRAY" }, token: "name", show: "relation", jsonKey: "name" },
      { name: "keywords", removedBy: { rule: "EMPTY_ARRAY" }, token: "name", show: "keyword" },
      ...frame("valid_from", "valid_until", "supersedes", "superseded_by", "status"),
      { name: "reason", removedBy: { rule: "MARK" }, token: "text", show: "reason" },
      ...frame("changed_by", "changed_at", "expires_on"),
      // docs/memory.md §3, §11: `details` holds what a source said (`rationale_quote`), so either tombstone
      // clears it; `reading` paraphrases like the statement and leaves with it. Package kinds, scope 0012.
      { name: "details", removedBy: { rule: "NULLIFY", source: "NULLIFY" }, token: "text", show: "statement" },
      { name: "reading", removedBy: { rule: "NULLIFY" }, token: "text", show: "statement" },
    ],
  },
  {
    table: "decision",
    covers: { rule: coversRule },
    columns: [
      ...frame("id", "rule_id", "version", "kind", "origin", "decided_by", "decided_by_identity", "decided_at"),
      { name: "reason", removedBy: { rule: "MARK" }, nullable: true, token: "text", show: "reason" },
      ...frame("new_version", "mode", "classification_id"),
    ],
  },
  {
    table: "entity_version",
    covers: { entity: (t, row) => `${t} = 'entity/' || ${row}id` },
    insertGuardBody: ENTITY_VERSION_NOT_REDACTED,
    columns: [
      ...frame("id", "version", "type"),
      { name: "name", removedBy: { entity: "MARK" }, token: "name", show: "name" },
      { name: "aliases", removedBy: { entity: "EMPTY_ARRAY" }, token: "name", show: "alias" },
      ...frame("parent_id", "status", "valid_from", "valid_to"),
      { name: "evidence", removedBy: { entity: "NULLIFY" }, token: "text", show: "evidence" },
      ...frame("change", "channel", "changed_by", "changed_at"),
      { name: "reason", removedBy: { entity: "MARK" }, token: "text", show: "reason" },
    ],
  },
  {
    table: "link",
    covers: { link: (t, row) => `${t} = 'link/' || ${row}id` },
    otherUpdate:
      "OLD.valid_to IS NULL AND NEW.valid_to IS NOT NULL AND NEW.reason IS OLD.reason AND NEW.evidence IS OLD.evidence",
    insertGuardBody: LINK_NOT_REDACTED,
    columns: [
      ...frame("seq", "id", "from_ref", "to_ref", "type", "origin", "confidence"),
      { name: "reason", removedBy: { link: "MARK" }, nullable: true, token: "text", show: "reason" },
      { name: "evidence", removedBy: { link: "NULLIFY" }, token: "text", show: "evidence" },
      { name: "valid_from" },
      { name: "valid_to", changedByOtherUpdate: true },
      ...frame("created_at", "created_by", "follows_proposal"),
    ],
  },
  {
    table: "review",
    covers: { entity: coversReview, link: coversReview },
    columns: [
      ...frame("seq", "id", "target", "verdict", "decided_by", "decided_by_identity", "decided_at"),
      { name: "reason", removedBy: { entity: "MARK", link: "MARK" }, nullable: true, token: "text", show: "reason" },
      { name: "new_version" },
      { name: "via" },
    ],
  },
  {
    table: "move_request",
    covers: { entity: coversMoveRequest },
    otherUpdate:
      "OLD.status = 'open' AND NEW.status <> 'open' AND NEW.reason IS OLD.reason" +
      ` AND (NEW.decision_reason IS NULL OR NEW.decision_reason = '${REDACTED_TEXT}' OR NOT EXISTS (SELECT 1 FROM redaction WHERE ${coversMoveRequest("target", "NEW.")}))` +
      " AND (NEW.status IS 'declined' OR NOT EXISTS (SELECT 1 FROM redaction WHERE target = 'entity/' || NEW.to_parent))" +
      " AND NOT EXISTS (SELECT 1 FROM redaction WHERE target = 'entity/' || NEW.entity_id)",
    columns: [
      ...frame("seq", "id", "entity_id", "base_version", "from_parent", "to_parent", "subtree_size", "holds_below"),
      { name: "reason", removedBy: { entity: "MARK" }, token: "text", show: "reason" },
      ...frame("channel", "requested_by", "requested_at"),
      { name: "status", changedByOtherUpdate: true },
      { name: "decided_by", changedByOtherUpdate: true },
      { name: "decided_by_identity", changedByOtherUpdate: true },
      { name: "decided_at", changedByOtherUpdate: true },
      { name: "decision_reason", removedBy: { entity: "MARK" }, nullable: true, token: "text", show: "reason" },
      { name: "new_version", changedByOtherUpdate: true },
    ],
  },
  {
    table: "entity_identifier",
    covers: { entity: (t, row) => `${t} = 'entity/' || ${row}entity_id` },
    otherUpdate:
      "OLD.valid_until IS NULL AND NEW.valid_until IS NOT NULL AND NEW.ended_by IS NOT NULL AND NEW.value IS OLD.value" +
      " AND NEW.display_name IS OLD.display_name AND NEW.evidence IS OLD.evidence",
    columns: [
      ...frame("seq", "id", "entity_id", "kind", "system"),
      { name: "value", removedBy: { entity: "NULLIFY" }, nullable: true, token: "name", show: "sender" },
      ...frame("role_address", "origin"),
      { name: "evidence", removedBy: { entity: "NULLIFY" }, nullable: true, token: "text", show: "evidence" },
      { name: "display_name", removedBy: { entity: "NULLIFY" }, nullable: true, token: "name", show: "name" },
      ...frame("display_as_of", "valid_from"),
      { name: "valid_until", changedByOtherUpdate: true },
      { name: "created_by" },
      { name: "ended_by", changedByOtherUpdate: true },
    ],
  },
  {
    table: "entity_merge",
    covers: { entity: (t, row) => `(${t} = 'entity/' || ${row}from_id OR ${t} = 'entity/' || ${row}into_id)` },
    columns: [
      ...frame("seq", "id", "from_id", "into_id", "from_version", "decided_by", "decided_by_identity", "decided_at"),
      { name: "reason", removedBy: { entity: "MARK" }, token: "text", show: "reason" },
      { name: "moved" },
    ],
  },
  {
    table: "entity_split",
    covers: {
      entity: (t, row) =>
        `${t} IN (SELECT 'entity/' || m.from_id FROM entity_merge m WHERE m.id = ${row}merge_id UNION ALL SELECT 'entity/' || m.into_id FROM entity_merge m WHERE m.id = ${row}merge_id)`,
    },
    columns: [
      ...frame("seq", "id", "merge_id", "revived_version", "decided_by", "decided_by_identity", "decided_at"),
      { name: "reason", removedBy: { entity: "MARK" }, token: "text", show: "reason" },
      ...frame("moved_back", "undecided"),
    ],
  },
  {
    table: "source_version",
    covers: { source: coversSource("source_id") },
    columns: [
      ...frame("source_id", "version"),
      { name: "title", removedBy: { source: "MARK" }, nullable: true, token: "name", show: "title" },
      { name: "occurred_at" },
      { name: "sender", removedBy: { source: "NULLIFY" }, token: "name", show: "sender" },
      { name: "link", removedBy: { source: "NULLIFY" }, token: "text", show: "link" },
      { name: "excerpt", removedBy: { source: "MARK" }, nullable: true, token: "text", show: "excerpt" },
      { name: "fulltext_sha256", removedBy: { source: "EMPTY" }, token: "none" },
      ...frame("changes", "fetched_at", "feeder"),
    ],
  },
  {
    table: "source_version_segment",
    covers: { source: coversSource("source_id") },
    columns: [
      ...frame("source_id", "version", "n", "start_s"),
      { name: "speaker", removedBy: { source: "NULLIFY" }, token: "name", show: "speaker" },
      { name: "text", removedBy: { source: "MARK" }, token: "text", show: "segment" },
      { name: "heading_path", removedBy: { source: "NULLIFY" }, token: "name", show: "heading", jsonArray: true },
    ],
  },
  {
    table: "source_version_attachment",
    covers: { source: coversSource("source_id") },
    columns: [
      ...frame("source_id", "version", "n"),
      { name: "filename", removedBy: { source: "MARK" }, token: "text", show: "attachment" },
      ...frame("media_type", "size"),
      { name: "external", removedBy: { source: "NULLIFY" }, token: "text", show: "attachment" },
      { name: "text", removedBy: { source: "MARK" }, nullable: true, token: "text", show: "attachment" },
      { name: "text_origin" },
    ],
  },
  {
    table: "source_participant",
    covers: { source: coversSource("source_id") },
    columns: [
      ...frame("source_id", "version", "n"),
      { name: "name", removedBy: { source: "MARK" }, token: "name", show: "speaker" },
      { name: "address", removedBy: { source: "NULLIFY" }, token: "name", show: "sender" },
    ],
  },
  {
    // A foreign grant's own copy: no reader of knowledge opens it, so it gives no search token and no preview line.
    table: "source_lane",
    covers: { source: coversSource("source_id") },
    columns: [
      ...frame("feeder", "source_id", "version"),
      { name: "request_json", removedBy: { source: "MARK" }, token: "none" },
      { name: "fulltext_sha256", removedBy: { source: "EMPTY" }, token: "none" },
      { name: "stored_at" },
    ],
  },
  {
    // architecture.md §16.4: the entity's name as of the row goes with the entity; `subject_ref` is `entity/<id>` for an entity subject.
    table: "sealed_version_subject",
    covers: { entity: (t, row) => `${t} = ${row}subject_ref` },
    columns: [
      ...frame("entry_id", "n", "seq", "subject_type", "subject_ref"),
      { name: "subject_label", removedBy: { entity: "MARK" }, nullable: true, token: "name", show: "name" },
      ...frame("by", "at"),
    ],
  },
  {
    // architecture.md §17.6: the ask's reason is foreign text and goes with the rule; open → closed once is its only other
    // update, and a decision it names is a person's decision of the same rule whose kind matches the outcome.
    table: "trust_ask",
    covers: { rule: coversRule },
    otherUpdate:
      "OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL AND NEW.reason IS OLD.reason" +
      " AND (NEW.decision_id IS NULL OR EXISTS (SELECT 1 FROM decision d WHERE d.id = NEW.decision_id AND d.rule_id = NEW.rule_id" +
      " AND d.decided_by IS NEW.closed_by AND ((NEW.outcome IS 'confirmed' AND d.kind IN ('confirm','review'))" +
      " OR (NEW.outcome IS 'rejected' AND d.kind IN ('reject','revoke')))))",
    columns: [
      ...frame("id", "rule_id", "version", "asked_by"),
      { name: "reason", removedBy: { rule: "MARK" }, token: "text", show: "reason" },
      { name: "asked_at" },
      { name: "closed_at", changedByOtherUpdate: true },
      { name: "closed_by", changedByOtherUpdate: true },
      { name: "outcome", changedByOtherUpdate: true },
      { name: "decision_id", changedByOtherUpdate: true },
    ],
  },
];

function sqlString(value: string): string {
  return `'${value}'`;
}

function ruleValue(rule: RedactionRule): string {
  switch (rule) {
    case "NULLIFY":
      return "NULL";
    case "MARK":
      return sqlString(REDACTED_TEXT);
    case "EMPTY_ARRAY":
      return "'[]'";
    case "EMPTY":
      return "''";
    case "ADDRESS":
      return sqlString(REDACTED_ADDRESS);
    case "RESULTS":
      return sqlString(REDACTED_RESULTS);
  }
}

/** `MARK` and `EMPTY` keep a `NULL`; every other rule has one fixed value. */
function keepsNull(column: RedactionColumn, rule: RedactionRule): boolean {
  return column.nullable === true && (rule === "MARK" || rule === "EMPTY");
}

/** One way a tombstone reaches a row: review has two kinds with the same cover and one effect. */
interface Removal {
  kind: TargetKind;
  covers: (t: string, row: string) => string;
  removed: readonly { column: RedactionColumn; rule: RedactionRule }[];
  /** Content columns of other kinds, which this removal must leave unchanged. */
  kept: readonly RedactionColumn[];
}

function removalsOf(table: RedactionTable): Removal[] {
  const removals: Removal[] = [];
  for (const [kind, covers] of Object.entries(table.covers) as [TargetKind, (t: string, row: string) => string][]) {
    const removed = table.columns.flatMap((column) => {
      const rule = column.removedBy?.[kind];
      return rule === undefined ? [] : [{ column, rule }];
    });
    const kept = table.columns.filter((c) => c.removedBy !== undefined && c.removedBy[kind] === undefined);
    const same = removals.some((r) => r.covers === covers && r.removed.length === removed.length);
    if (!same) removals.push({ kind, covers, removed, kept });
  }
  return removals;
}

/** A single nullable column goes through a `WHERE`, so a row without text is not rewritten at all. */
function filteredColumn(removal: Removal): string | undefined {
  const [only] = removal.removed;
  if (removal.removed.length !== 1 || only === undefined) return undefined;
  return keepsNull(only.column, only.rule) ? only.column.name : undefined;
}

function applyUpdate(table: RedactionTable, removal: Removal): string {
  const filtered = filteredColumn(removal);
  const assignments = removal.removed.map(({ column, rule }) =>
    filtered === undefined && keepsNull(column, rule)
      ? `${column.name} = CASE WHEN ${column.name} IS NULL THEN NULL ELSE ${ruleValue(rule)} END`
      : `${column.name} = ${ruleValue(rule)}`,
  );
  const where = removal.covers("NEW.target", "");
  const notNull = filtered === undefined ? "" : ` AND ${filtered} IS NOT NULL`;
  return `UPDATE ${table.table} SET ${assignments.join(", ")} WHERE ${where}${notNull};`;
}

function removalCondition(removal: Removal): string {
  const filtered = filteredColumn(removal);
  const open = `EXISTS (SELECT 1 FROM redaction_open WHERE ${removal.covers("target", "OLD.")})`;
  const kept = removal.kept.map((c) => `NEW.${c.name} IS OLD.${c.name}`);
  const values = removal.removed.map(({ column, rule }) =>
    filtered === undefined && keepsNull(column, rule)
      ? `NEW.${column.name} IS (CASE WHEN OLD.${column.name} IS NULL THEN NULL ELSE ${ruleValue(rule)} END)`
      : `NEW.${column.name} IS ${ruleValue(rule)}`,
  );
  return [open, ...kept, ...values].join(" AND ");
}

function updateGuard(table: RedactionTable): [string, string] {
  const name = `${table.table}_${table.otherUpdate === undefined ? "redaction_only" : "update_guard"}`;
  const frames = table.columns.filter((c) => c.removedBy === undefined && c.changedByOtherUpdate !== true);
  const unchanged = frames.map((c) => `NEW.${c.name} IS OLD.${c.name}`);
  const removals = removalsOf(table).map(removalCondition);
  const held = table.columns.filter((c) => c.changedByOtherUpdate === true).map((c) => `NEW.${c.name} IS OLD.${c.name}`);
  const branches = table.otherUpdate === undefined
    ? removals
    : [table.otherUpdate, ...removals.map((r) => [...held, r].join(" AND "))];
  const allowed = branches.length === 1 ? branches : [`(${branches.map((b) => `(${b})`).join(" OR ")})`];
  const when = [...unchanged, ...allowed].join(" AND ");
  return [name, `CREATE TRIGGER ${name} BEFORE UPDATE ON ${table.table} WHEN NOT (${when}) BEGIN SELECT RAISE(ABORT, 'append-only'); END`];
}

function insertGuard(table: RedactionTable): [string, string] {
  const name = `${table.table}_not_redacted`;
  if (table.insertGuardBody !== undefined) {
    return [name, `CREATE TRIGGER ${name} BEFORE INSERT ON ${table.table} BEGIN ${table.insertGuardBody} END`];
  }
  const covered = removalsOf(table).map((r) => r.covers("target", "NEW.")).join(" OR ");
  return [name, `CREATE TRIGGER ${name} BEFORE INSERT ON ${table.table} WHEN EXISTS (SELECT 1 FROM redaction WHERE ${covered}) BEGIN SELECT RAISE(ABORT, 'redacted'); END`];
}

/** Trigger texts of the registry: `apply` is `redaction_apply`; one update guard and one insert guard per table, by trigger name. */
export function redactionSql(tables: readonly RedactionTable[]): {
  apply: string;
  updateGuards: Record<string, string>;
  insertGuards: Record<string, string>;
} {
  const updates = tables.flatMap((t) => removalsOf(t).map((r) => applyUpdate(t, r)));
  return {
    apply: `CREATE TRIGGER redaction_apply AFTER INSERT ON redaction BEGIN ${updates.join(" ")} INSERT INTO redaction_seal (redaction_seq) VALUES (NEW.seq); END`,
    updateGuards: Object.fromEntries(tables.map(updateGuard)),
    insertGuards: Object.fromEntries(tables.map(insertGuard)),
  };
}
