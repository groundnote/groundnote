import type { Db } from "../db/connection.js";
import { ftsRow, reindexRule } from "../db/fts.js";
import { removeEntityFts } from "../graph/fts.js";
import { LEXICAL_TABLES } from "../search/lexical/schema.js";
import type { LexicalOptions } from "../search/lexical/options.js";
import { countRuleVectors, deleteRuleVectors, VECTOR_TABLES } from "../search/semantic/vector-store.js";
import { citingRules, type ParsedTarget, type RuleRow } from "./targets.js";

export interface PurgeContext {
  lexical: LexicalOptions;
}

export interface DerivedPurge {
  readonly name: string;
  /** Tables of the scope file this entry keeps clean; the classification test reads them. */
  readonly tables: readonly string[];
  /** A whole rule was redacted. Returns the rows removed. */
  readonly purgeRule?: (db: Db, rule: RuleRow, ctx: PurgeContext) => number;
  /** A source was redacted; `citing` are the rules whose quote just went. Returns the rows changed. */
  readonly purgeSource?: (db: Db, source: { id: string; citing: readonly RuleRow[] }, ctx: PurgeContext) => number;
  /** An entity was redacted. Returns the rows removed. */
  readonly purgeEntity?: (db: Db, entity: { id: string; seq: number }, ctx: PurgeContext) => number;
}

interface CurrentText {
  status: string;
  keywords: string;
  statement: string;
  relations: string;
  quote: string;
}

function currentText(db: Db, ruleId: string): CurrentText {
  return db
    .prepare("SELECT status, keywords, statement, relations, quote FROM current_version WHERE rule_id = ?")
    .get(ruleId) as CurrentText;
}

function indexRows(db: Db, seq: number): number {
  const count = (table: string, key: string): number =>
    (db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${key} = ?`).get(seq) as { n: number }).n;
  return (
    count("rule_fts", "rowid") + count("lex_word", "rowid") + count("lex_stem", "rowid") + count("lex_tri", "rowid") + count("lex_doc", "seq")
  );
}

/** Rows of the derived indexes a tombstone of this target would touch; the count on the preview page. */
export function derivedRowsOf(db: Db, target: ParsedTarget): number {
  switch (target.kind) {
    case "rule": {
      const seq = db.prepare("SELECT seq FROM rule WHERE id = ?").pluck().get(target.id) as number | undefined;
      if (seq === undefined) return 0;
      const rejected = db.prepare("SELECT count(*) AS n FROM rejected_fts WHERE rowid = ?").get(seq) as { n: number };
      return indexRows(db, seq) + rejected.n + countRuleVectors(db, target.id);
    }
    case "source": {
      const readings = db.prepare("SELECT count(*) AS n FROM source_reading WHERE source_id = ?").get(target.id) as { n: number };
      return citingRules(db, target.id).length + readings.n;
    }
    case "entity": {
      const row = db.prepare("SELECT count(*) AS n FROM entity_fts WHERE rowid = (SELECT seq FROM entity WHERE id = ?)").get(target.id) as { n: number };
      return row.n;
    }
    case "link":
      return 0;
  }
}

/** `reindexRule` leaves a redacted rule without rows, like a rejected one. */
function removeRuleFromIndex(db: Db, rule: RuleRow, ctx: PurgeContext): number {
  const before = indexRows(db, rule.seq);
  reindexRule(db, rule.id, ctx.lexical);
  return before - indexRows(db, rule.seq);
}

/** The statement stays searchable; `ftsRow` maps the removed quote to nothing. */
function reindexCitingRules(db: Db, source: { citing: readonly RuleRow[] }, ctx: PurgeContext): number {
  let changed = 0;
  for (const rule of source.citing) {
    if (currentText(db, rule.id).status === "rejected") continue;
    reindexRule(db, rule.id, ctx.lexical);
    changed++;
  }
  return changed;
}

function removeRejected(db: Db, rule: RuleRow): number {
  return db.prepare("DELETE FROM rejected_fts WHERE rowid = ?").run(rule.seq).changes;
}

/** The rejected rules among `citing`, unless a tombstone of their own has removed them already. */
function requoteRejected(db: Db, source: { citing: readonly RuleRow[] }): number {
  const redacted = db.prepare("SELECT 1 FROM redaction WHERE target = ?");
  const remove = db.prepare("DELETE FROM rejected_fts WHERE rowid = ?");
  const add = db.prepare("INSERT INTO rejected_fts (rowid, keywords, statement, relations, quote) VALUES (?, ?, ?, ?, ?)");
  let changed = 0;
  for (const rule of source.citing) {
    const current = currentText(db, rule.id);
    if (current.status !== "rejected" || redacted.get(`rule/${rule.id}`) !== undefined) continue;
    if (remove.run(rule.seq).changes === 0) continue;
    const row = ftsRow(current);
    add.run(rule.seq, row.keywords, row.statement, row.relations, row.quote);
    changed++;
  }
  return changed;
}

/**
 * Every derived index of a scope file, one entry each (docs/redaction.md 4.2). A later index adds one
 * entry and nothing else; the classification test fails for a table in no entry.
 */
export const DERIVED_PURGES: readonly DerivedPurge[] = [
  { name: "vectors", tables: VECTOR_TABLES, purgeRule: (db, rule) => deleteRuleVectors(db, rule.id) },
  {
    name: "rule-index",
    tables: ["rule_fts", ...LEXICAL_TABLES, "lex_meta", "lex_word_vocab", "lex_stem_vocab"],
    purgeRule: removeRuleFromIndex,
    purgeSource: reindexCitingRules,
  },
  { name: "rejected-index", tables: ["rejected_fts"], purgeRule: removeRejected, purgeSource: requoteRejected },
  { name: "entity-index", tables: ["entity_fts"], purgeEntity: (db, entity) => removeEntityFts(db, entity.seq) },
  { name: "source-reading", tables: ["source_reading"], purgeSource: (db, source) => db.prepare("DELETE FROM source_reading WHERE source_id = ?").run(source.id).changes },
];
