import type { Db } from "../db/connection.js";
import { REDACTION_COLUMNS, type ContentField, type RedactionColumn, type RedactionTable, type TargetKind } from "../db/redaction-columns.js";
import { scopeOfRuleId } from "../domain/ids.js";
import { scopeOfEntityId, scopeOfLinkId } from "../graph/ids.js";
import { mergeGroupOf } from "../graph/merge.js";

/** A target without a version; a mail id holds an `@`, so the check is per kind (docs/redaction.md §1). */
export interface ParsedTarget {
  kind: TargetKind;
  id: string;
}

const KINDS: readonly TargetKind[] = ["rule", "source", "entity", "link"];

/** `undefined` for anything a tombstone may not name: other kinds, a version, `source/manual:…`. */
export function parseTarget(target: string): ParsedTarget | undefined {
  const slash = target.indexOf("/");
  const kind = KINDS.find((k) => k === target.slice(0, slash));
  const id = target.slice(slash + 1);
  if (kind === undefined || id === "") return undefined;
  if (kind === "source") return id.startsWith("manual:") ? undefined : { kind, id };
  return id.includes("@") ? undefined : { kind, id };
}

const EXISTS: Readonly<Record<TargetKind, string>> = {
  rule: "SELECT 1 FROM rule WHERE id = ?",
  source: "SELECT 1 FROM source WHERE id = ?",
  entity: "SELECT 1 FROM entity WHERE id = ?",
  link: "SELECT 1 FROM link WHERE id = ?",
};

export function targetExists(db: Db, target: ParsedTarget): boolean {
  return db.prepare(EXISTS[target.kind]).get(target.id) !== undefined;
}

/** A rule, entity or link id names its scope; a source id does not and may exist in two (docs/redaction.md 5.2). */
export function belongsToScope(target: ParsedTarget, scope: string): boolean {
  switch (target.kind) {
    case "rule":
      return scopeOfRuleId(target.id) === scope;
    case "entity":
      return scopeOfEntityId(target.id) === scope;
    case "link":
      return scopeOfLinkId(target.id) === scope;
    case "source":
      return true;
  }
}

export type { ContentField };

/** One piece of what the person is about to remove; foreign text, escaped by the page. */
export interface ContentLine {
  field: ContentField;
  text: string;
}

/** Text on the preview page stops here; a mail may be megabytes long. */
const CONTENT_CHARS = 2000;
const CONTENT_ROWS = 50;

export interface RemovedColumn {
  table: RedactionTable;
  column: RedactionColumn;
}

/** What a tombstone of this kind removes, table by table and column by column: the registry decides, never a list here. */
export function removedColumns(kind: TargetKind): RemovedColumn[] {
  return REDACTION_COLUMNS.flatMap((table) =>
    table.covers[kind] === undefined ? [] : table.columns.filter((column) => column.removedBy?.[kind] !== undefined).map((column) => ({ table, column })),
  );
}

/** The texts one column holds for the target; a JSON column gives its strings. */
export function removedTexts(db: Db, target: ParsedTarget, { table, column }: RemovedColumn, limit?: number): string[] {
  const covers = table.covers[target.kind];
  if (covers === undefined) return [];
  const sql = `SELECT ${column.name} FROM ${table.table} WHERE ${covers("@t", "")}${limit === undefined ? "" : ` LIMIT ${String(limit)}`}`;
  const cells = db.prepare(sql).pluck().all({ t: `${target.kind}/${target.id}` }) as (string | null)[];
  const texts = cells.filter((cell): cell is string => cell !== null);
  if (column.removedBy?.[target.kind] !== "EMPTY_ARRAY" && column.jsonArray !== true) return texts;
  const { jsonKey } = column;
  return texts.flatMap((cell) => {
    const items = JSON.parse(cell) as unknown[];
    return jsonKey === undefined ? (items as string[]) : (items as Record<string, string>[]).flatMap((item) => item[jsonKey] ?? []);
  });
}

function linesOf(field: ContentField, texts: readonly string[]): ContentLine[] {
  return [...new Set(texts.filter((text) => text !== ""))].map((text) => ({ field, text: Array.from(text).slice(0, CONTENT_CHARS).join("") }));
}

/** The frame of a link: it stays, and without it the person cannot tell which link goes. */
function linkFrame(db: Db, id: string): ContentLine[] {
  const row = db.prepare("SELECT from_ref, to_ref, type FROM link WHERE id = ?").get(id) as { from_ref: string; to_ref: string; type: string } | undefined;
  return row === undefined ? [] : [...linesOf("type", [row.type]), ...linesOf("from", [row.from_ref]), ...linesOf("to", [row.to_ref])];
}

/** What the target holds, so the person sees what goes (docs/redaction.md 5.2). Read only. */
export function contentOf(db: Db, target: ParsedTarget): ContentLine[] {
  const removed = removedColumns(target.kind).flatMap((removedColumn) => {
    const { show } = removedColumn.column;
    return show === undefined ? [] : linesOf(show, removedTexts(db, target, removedColumn, CONTENT_ROWS));
  });
  return target.kind === "link" ? [...linkFrame(db, target.id), ...removed] : removed;
}

export interface RuleRow {
  id: string;
  seq: number;
}

/** Every rule with a version that cites the source; a rule's source never changes between versions. */
export function citingRules(db: Db, sourceId: string): RuleRow[] {
  return db
    .prepare("SELECT DISTINCT r.id, r.seq FROM rule r JOIN rule_version v ON v.rule_id = r.id WHERE v.source_id = ? ORDER BY r.seq")
    .all(sourceId) as RuleRow[];
}

export const MAX_DEPENDENTS = 49;

export interface Dependent {
  ref: string;
  kind: "entity" | "link" | "rule";
  preselected: boolean;
  /** A link that followed the proposal of the redacted rule: its reason and evidence are the quote, so it goes too (D416). */
  required: boolean;
}

export interface Dependents {
  dependents: Dependent[];
  truncated: number;
}

function linksTouching(db: Db, target: string, attachmentPrefix: string | null): string[] {
  const rows = db
    .prepare(
      `SELECT 'link/' || l.id AS ref FROM link l
       WHERE (l.from_ref = @target OR l.to_ref = @target OR substr(l.from_ref, 1, length(@prefix)) = @prefix
              OR substr(l.to_ref, 1, length(@prefix)) = @prefix)
         AND NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'link/' || l.id)
       ORDER BY l.seq`,
    )
    .all({ target, prefix: attachmentPrefix }) as { ref: string }[];
  return rows.map((row) => row.ref);
}

/**
 * The links whose reason and evidence copy a quote this target removes (D416): those that followed the proposal of the
 * rule, or of each rule citing the source, since the source's tombstone takes their quote too. Never cut by
 * `MAX_DEPENDENTS`: the preview always offers them and a redaction without them is refused.
 */
export function requiredLinks(db: Db, target: ParsedTarget): string[] {
  if (target.kind !== "rule" && target.kind !== "source") return [];
  const rules = target.kind === "rule" ? [`rule/${target.id}`] : citingRules(db, target.id).map((rule) => `rule/${rule.id}`);
  const following = db
    .prepare(
      `SELECT 'link/' || l.id FROM link l WHERE l.from_ref = ? AND l.follows_proposal = 1
         AND NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'link/' || l.id) ORDER BY l.seq`,
    )
    .pluck();
  return rules.flatMap((rule) => following.all(rule) as string[]);
}

const redacted = (db: Db, ref: string): boolean => db.prepare("SELECT 1 FROM redaction WHERE target = ?").get(ref) !== undefined;

/**
 * What the preview offers next to a target (docs/redaction.md §2): for an entity first the other entities of its
 * merge group (`mergeGroupOf`), preselected, since each holds a spelling of its name; links touching the target or
 * one of them, also through an attachment of a source, preselected; for a source the rules citing it, not preselected.
 * The links that hold a copy of a quote the target removes come first and are required, whatever the limit (D416).
 */
export function dependentsOf(db: Db, target: ParsedTarget): Dependents {
  const ref = `${target.kind}/${target.id}`;
  const source = target.kind === "source";
  const predecessors = target.kind === "entity" ? mergeGroupOf(db, target.id).map((id) => `entity/${id}`).filter((entity) => !redacted(db, entity)) : [];
  const links = [...new Set([ref, ...predecessors].flatMap((end) => linksTouching(db, end, source ? `attachment/${target.id}#` : null)))];
  const rules = source ? citingRules(db, target.id).filter((rule) => !redacted(db, `rule/${rule.id}`)) : [];
  const required = requiredLinks(db, target);
  const must = new Set(required);
  const rest: Dependent[] = [
    ...predecessors.map((entity) => ({ ref: entity, kind: "entity" as const, preselected: true, required: false })),
    ...links.filter((link) => !must.has(link)).map((link) => ({ ref: link, kind: "link" as const, preselected: true, required: false })),
    ...rules.map((rule) => ({ ref: `rule/${rule.id}`, kind: "rule" as const, preselected: false, required: false })),
  ];
  const room = Math.max(0, MAX_DEPENDENTS - required.length);
  const shown = required.map((link) => ({ ref: link, kind: "link" as const, preselected: true, required: true }));
  return { dependents: [...shown, ...rest.slice(0, room)], truncated: Math.max(0, rest.length - room) };
}

/** Rows a tombstone of this target covers, per table of the registry. */
export function coveredRows(db: Db, target: ParsedTarget): Record<string, number> {
  const counts: Record<string, number> = {};
  const t = `${target.kind}/${target.id}`;
  for (const table of REDACTION_COLUMNS) {
    const covers = table.covers[target.kind];
    if (covers === undefined) continue;
    const { n } = db.prepare(`SELECT count(*) AS n FROM ${table.table} WHERE ${covers("@t", "")}`).get({ t }) as { n: number };
    counts[table.table] = n;
  }
  return counts;
}

export interface Stamp {
  rows: number;
  max_version: number;
  max_decision: number;
}

const MAX_OF: Readonly<Record<TargetKind, { version: string; decision: string }>> = {
  rule: {
    version: "SELECT coalesce(max(version), 0) AS n FROM rule_version WHERE rule_id = @id",
    decision: "SELECT coalesce(max(id), 0) AS n FROM decision WHERE rule_id = @id",
  },
  source: {
    version: "SELECT coalesce(max(version), 0) AS n FROM rule_version WHERE source_id = @id",
    decision: "SELECT coalesce(max(id), 0) AS n FROM decision WHERE rule_id IN (SELECT rule_id FROM rule_version WHERE source_id = @id)",
  },
  entity: {
    version: "SELECT coalesce(max(version), 0) AS n FROM entity_version WHERE id = @id",
    decision: "SELECT coalesce(max(seq), 0) AS n FROM review WHERE substr(target, 1, length('entity/' || @id) + 1) = 'entity/' || @id || '@'",
  },
  link: {
    version: "SELECT 0 AS n WHERE @id IS NOT NULL",
    decision: "SELECT coalesce(max(seq), 0) AS n FROM review WHERE target = 'link/' || @id",
  },
};

/** Counts and version numbers only; append-only means any change shows up here (docs/redaction.md 5.4). */
export function stampOf(db: Db, target: ParsedTarget): Stamp {
  const max = MAX_OF[target.kind];
  const value = (sql: string): number => (db.prepare(sql).get({ id: target.id }) as { n: number }).n;
  return {
    rows: Object.values(coveredRows(db, target)).reduce((sum, n) => sum + n, 0),
    max_version: value(max.version),
    max_decision: value(max.decision),
  };
}
