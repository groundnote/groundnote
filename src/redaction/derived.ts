import type { Db } from "../db/connection.js";
import { ftsRow, reindexRule } from "../db/fts.js";
import { removeEntityFts } from "../graph/fts.js";
import { LEXICAL_TABLES } from "../search/lexical/schema.js";
import { countSourcePassages, PASSAGE_INDEX_TABLES, purgeSourcePassages } from "../db/passages.js";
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
      const ensured = db.prepare("SELECT count(*) AS n FROM identity_ensure WHERE source_id = ?").get(target.id) as { n: number };
      return citingRules(db, target.id).length + readings.n + ensured.n + countSourcePassages(db, target.id);
    }
    case "entity": {
      const row = db.prepare("SELECT count(*) AS n FROM entity_fts WHERE rowid = (SELECT seq FROM entity WHERE id = ?)").get(target.id) as { n: number };
      const ensured = db.prepare("SELECT count(*) AS n FROM identity_ensure WHERE entity_id = ?").get(target.id) as { n: number };
      return row.n + ensured.n;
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
function removeProposalHold(db: Db, rule: RuleRow): number {
  return db.prepare("DELETE FROM proposal_wait WHERE rule_id = ?").run(rule.id).changes + db.prepare("DELETE FROM proposal_key WHERE rule_id = ?").run(rule.id).changes;
}

/**
 * A source's tombstone empties `details` of every version that cites it (scope 0012), so a pair key of a fact, trait or
 * commitment would keep its subject, person or parties: the versions of the source lose their rows (scope 0075).
 */
function purgeSourceKeys(db: Db, sourceId: string): number {
  return db.prepare("DELETE FROM statement_key WHERE (rule_id, version) IN (SELECT rule_id, version FROM rule_version WHERE source_id = ?)").run(sourceId).changes;
}

/** A waiting proposal whose quote went is judged on nothing, so it waits no longer. */
function removeSourceHold(db: Db, source: { id: string; citing: readonly RuleRow[] }): number {
  const keys = db.prepare("DELETE FROM proposal_key WHERE source_id = ?").run(source.id).changes;
  const waits = source.citing.reduce((n, rule) => n + db.prepare("DELETE FROM proposal_wait WHERE rule_id = ?").run(rule.id).changes, 0);
  return keys + waits;
}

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
  // D403: the passages of a source are cut from its text; they go with it, lexical rows and vectors too.
  { name: "passage-index", tables: PASSAGE_INDEX_TABLES, purgeSource: (db, source) => purgeSourcePassages(db, source.id) },
  { name: "source-reading", tables: ["source_reading"], purgeSource: (db, source) => db.prepare("DELETE FROM source_reading WHERE source_id = ?").run(source.id).changes },
  // Package kinds (docs/memory.md §2, "Quote support"): no text, but a hash of the quote and the wait.
  { name: "proposal-hold", tables: ["proposal_wait", "proposal_key"], purgeRule: removeProposalHold, purgeSource: removeSourceHold },
  // Scope 0075 (P-10703): a hash of the pair key, which holds the wording and `details`; the mark holds a rowid and a version.
  {
    name: "statement-keys",
    tables: ["statement_key", "statement_key_mark"],
    purgeRule: (db, rule) => db.prepare("DELETE FROM statement_key WHERE rule_id = ?").run(rule.id).changes,
    purgeSource: (db, source) => purgeSourceKeys(db, source.id),
  },
  // The key of `IdentityPort.ensure` holds a normalized name: a later call makes a new entity instead (docs/memory/identity.md).
  {
    name: "identity-ensure",
    tables: ["identity_ensure"],
    purgeEntity: (db, entity) => db.prepare("DELETE FROM identity_ensure WHERE entity_id = ?").run(entity.id).changes,
    purgeSource: (db, source) => db.prepare("DELETE FROM identity_ensure WHERE source_id = ?").run(source.id).changes,
  },
  // a page rests on the entries it showed: deleting one ref deletes the page (trigger), summary included
  {
    name: "knowledge-page",
    tables: ["knowledge_page", "knowledge_page_ref"],
    purgeRule: (db, rule) => db.prepare("DELETE FROM knowledge_page_ref WHERE rule = ?").run(`rule/${rule.id}`).changes,
    purgeEntity: (db, entity) => db.prepare("DELETE FROM knowledge_page WHERE entity = ?").run(`entity/${entity.id}`).changes,
  },
];
