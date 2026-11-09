import type { Config } from "../config/file.js";
import { passageResidue } from "../db/passages.js";
import { fts5Tables, type Db } from "../db/connection.js";
import type { OpsStore, PurgeState } from "../db/ops-store.js";
import { REDACTED_ADDRESS, REDACTED_RESULTS, REDACTED_TEXT, REDACTION_COLUMNS, type RedactionRule } from "../db/redaction-columns.js";
import { countRuleVectors } from "../search/semantic/vector-store.js";
import { archiveStrays } from "./purge.js";
import { citingRules, parseTarget, type ParsedTarget } from "./targets.js";

/** What a tombstone should have removed and did not; counts per place, never a value and never a ref. */
export interface ResidueHit {
  place: string;
  rows: number;
}

const quoted = (text: string): string => `'${text.replace(/'/g, "''")}'`;

/** SQL that is true when a column does not hold its redacted value. */
function differs(column: string, rule: RedactionRule): string {
  switch (rule) {
    case "NULLIFY":
      return `${column} IS NOT NULL`;
    case "MARK":
      return `${column} IS NOT NULL AND ${column} <> ${quoted(REDACTED_TEXT)}`;
    case "EMPTY_ARRAY":
      return `${column} IS NOT '[]'`;
    case "EMPTY":
      return `${column} IS NOT NULL AND ${column} <> ''`;
    case "ADDRESS":
      return `${column} IS NOT ${quoted(REDACTED_ADDRESS)}`;
    case "RESULTS":
      return `${column} IS NOT ${quoted(REDACTED_RESULTS)}`;
  }
}

function columnHits(db: Db, target: string, parsed: ParsedTarget): ResidueHit[] {
  const hits: ResidueHit[] = [];
  for (const table of REDACTION_COLUMNS) {
    const covers = table.covers[parsed.kind];
    if (covers === undefined) continue;
    for (const column of table.columns) {
      const rule = column.removedBy?.[parsed.kind];
      if (rule === undefined) continue;
      const { n } = db
        .prepare(`SELECT count(*) AS n FROM ${table.table} WHERE ${covers("@t", "")} AND ${differs(column.name, rule)}`)
        .get({ t: target }) as { n: number };
      if (n > 0) hits.push({ place: `${table.table}.${column.name}`, rows: n });
    }
  }
  return hits;
}

const RULE_ROWS: readonly (readonly [table: string, key: string])[] = [
  ["rule_fts", "rowid"], ["rejected_fts", "rowid"], ["lex_word", "rowid"], ["lex_stem", "rowid"], ["lex_tri", "rowid"], ["lex_doc", "seq"],
];
/** `trigramText` folds all fields into one body and ends with the quote, so without one it ends with its separator. */
const QUOTE_HELD_IN_TRIGRAMS = "substr(body, -3) <> ' ' || char(10) || ' '";
const QUOTED_INDEXES: readonly (readonly [table: string, holdsQuote: string])[] = [
  ["rule_fts", "quote <> ''"], ["rejected_fts", "quote <> ''"], ["lex_word", "quote <> ''"], ["lex_stem", "quote <> ''"], ["lex_tri", QUOTE_HELD_IN_TRIGRAMS],
];

function rowsOf(db: Db, table: string, key: string, value: number | string): number {
  return (db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${key} = ?`).get(value) as { n: number }).n;
}

function ruleIndexHits(db: Db, id: string): ResidueHit[] {
  const rule = db.prepare("SELECT seq FROM rule WHERE id = ?").get(id) as { seq: number } | undefined;
  if (rule === undefined) return [];
  const hits = RULE_ROWS.map(([table, key]) => ({ place: table, rows: rowsOf(db, table, key, rule.seq) }));
  return [...hits, { place: "vectors", rows: countRuleVectors(db, id) }].filter((hit) => hit.rows > 0);
}

function sourceIndexHits(db: Db, id: string): ResidueHit[] {
  const hits: ResidueHit[] = [];
  for (const rule of citingRules(db, id)) {
    for (const [table, holdsQuote] of QUOTED_INDEXES) {
      const { n } = db.prepare(`SELECT count(*) AS n FROM ${table} WHERE rowid = ? AND ${holdsQuote}`).get(rule.seq) as { n: number };
      if (n > 0) hits.push({ place: `${table}.quote`, rows: n });
    }
  }
  const readings = rowsOf(db, "source_reading", "source_id", id);
  if (readings > 0) hits.push({ place: "source_reading", rows: readings });
  const passages = passageResidue(db, id);
  return passages > 0 ? [...hits, { place: "passage", rows: passages }] : hits;
}

function entityIndexHits(db: Db, id: string): ResidueHit[] {
  const entity = db.prepare("SELECT seq FROM entity WHERE id = ?").get(id) as { seq: number } | undefined;
  if (entity === undefined) return [];
  const rows = rowsOf(db, "entity_fts", "rowid", entity.seq);
  return rows > 0 ? [{ place: "entity_fts", rows }] : [];
}

function indexHits(db: Db, parsed: ParsedTarget): ResidueHit[] {
  switch (parsed.kind) {
    case "rule":
      return ruleIndexHits(db, parsed.id);
    case "source":
      return sourceIndexHits(db, parsed.id);
    case "entity":
      return entityIndexHits(db, parsed.id);
    case "link":
      return [];
  }
}

function merged(hits: readonly ResidueHit[]): ResidueHit[] {
  const rows = new Map<string, number>();
  for (const hit of hits) rows.set(hit.place, (rows.get(hit.place) ?? 0) + hit.rows);
  return [...rows].map(([place, n]) => ({ place, rows: n }));
}

function hitsOf(db: Db, target: string): ResidueHit[] {
  const parsed = parseTarget(target);
  if (parsed === undefined) return [{ place: "redaction.target", rows: 1 }];
  return [...columnHits(db, target, parsed), ...indexHits(db, parsed)];
}

/** The file's tombstones and the journal's targets: a file can hold the journal's id on a decoy target. */
function redactedTargets(db: Db, journalTargets: readonly string[]): string[] {
  const inFile = db.prepare("SELECT target FROM redaction ORDER BY seq").pluck().all() as string[];
  return [...new Set([...inFile, ...journalTargets])];
}

/**
 * Covered rows with other values and index rows of redacted targets. Reads the rows, because a forged
 * file could carry a no-op apply trigger (docs/redaction.md §7). Empty on a clean file.
 */
export function residue(db: Db, journalTargets: readonly string[] = []): ResidueHit[] {
  return merged(redactedTargets(db, journalTargets).flatMap((target) => hitsOf(db, target)));
}

/** The same, per target and place, for `GET /ops/status`: the ops channel may name a ref, a restore report may not. */
export function residueByTarget(db: Db, journalTargets: readonly string[]): { target: string; where: string }[] {
  return redactedTargets(db, journalTargets).flatMap((target) => hitsOf(db, target).map((hit) => ({ target, where: hit.place })));
}

/** Tables without the `secure-delete` option in their `_config`; a rebuilt index must set it again (docs/redaction.md 4.1). */
function withoutSecureDelete(db: Db): string[] {
  return fts5Tables(db).filter((table) => {
    const row = db.prepare(`SELECT v FROM "${table}_config" WHERE k = 'secure-delete'`).get() as { v: unknown } | undefined;
    return row?.v !== 1;
  });
}

/** What `GET /ops/status` reports for one opened scope: ids, refs, counts and table names, never content (docs/redaction.md section 11). */
export function redactionFacts(ops: OpsStore, scope: string, db: Db, backup: Config["backup"]): {
  tombstones: number;
  journal_only: string[];
  file_only: string[];
  states: Record<PurgeState, number>;
  oldest_open_at: string | null;
  oldest_foreign_scrub_at: string | null;
  export_strays: number;
  residue: { target: string; where: string }[];
  fts_secure_delete_missing: string[];
} {
  const inJournal = ops.redactionJournal(scope);
  const inFile = db.prepare("SELECT id, target FROM redaction ORDER BY seq").all() as { id: string; target: string }[];
  const pair = (tombstone: { id: string; target: string }): string => `${tombstone.id}\0${tombstone.target}`;
  const journal = new Set(inJournal.map(pair));
  const file = new Set(inFile.map(pair));
  const { states, oldestOpenAt } = ops.purgeSummary(scope);
  return {
    tombstones: inFile.length,
    journal_only: inJournal.filter((entry) => !file.has(pair(entry))).map((entry) => entry.id),
    file_only: inFile.filter((row) => !journal.has(pair(row))).map((row) => row.id),
    states,
    oldest_open_at: oldestOpenAt,
    oldest_foreign_scrub_at: ops.oldestForeignScrubAt(scope),
    export_strays: archiveStrays(backup, scope),
    residue: residueByTarget(db, inJournal.map((entry) => entry.target)),
    fts_secure_delete_missing: withoutSecureDelete(db),
  };
}
