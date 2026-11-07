import { z } from "zod";
import { LexicalIndex, type LexicalDoc } from "../search/lexical/index.js";
import type { LexicalOptions } from "../search/lexical/options.js";
import { readingText } from "../search/semantic/text.js";
import { deleteRuleVectors, invalidateVectors } from "../search/semantic/vector-store.js";
import type { Db } from "./connection.js";
import { REDACTED_TEXT } from "./redaction-columns.js";

export interface FtsRow {
  keywords: string;
  statement: string;
  relations: string;
  quote: string;
}

const Keywords = z.array(z.string());
const Relations = z.array(z.object({ kind: z.string(), name: z.string() }));

/** The marker of a removed column is never indexed (docs/redaction.md 3.2). */
function indexedText(text: string): string {
  return text === REDACTED_TEXT ? "" : text;
}

/** The indexed text of one rule version, as stored in both FTS tables. */
export function ftsRow(version: {
  keywords: string;
  statement: string;
  relations: string;
  quote: string;
}): FtsRow {
  return {
    keywords: Keywords.parse(JSON.parse(version.keywords)).join(" "),
    statement: indexedText(version.statement),
    relations: Relations.parse(JSON.parse(version.relations))
      .map((r) => `${r.kind} ${r.name}`)
      .join(" "),
    quote: indexedText(version.quote),
  };
}

interface CurrentRow {
  seq: number;
  status: string;
  keywords: string;
  statement: string;
  relations: string;
  quote: string;
  reading: string | null;
  valid_from: string;
  valid_until: string | null;
}

const Status = z.enum(["proposed", "confirmed", "superseded"]);

const CURRENT_COLUMNS = "r.seq, c.status, c.keywords, c.statement, c.relations, c.quote, c.reading, c.valid_from, c.valid_until";

function lexicalDoc(row: CurrentRow): LexicalDoc {
  return { ...ftsRow(row), reading: readingText(row.reading), seq: row.seq, status: Status.parse(row.status), validFrom: row.valid_from, validUntil: row.valid_until };
}

/** Every rule that belongs in the search index: current versions that are neither rejected nor redacted, by `seq`. */
function indexableDocs(db: Db): LexicalDoc[] {
  const rows = db
    .prepare(
      `SELECT ${CURRENT_COLUMNS} FROM rule r JOIN current_version c ON c.rule_id = r.id
       WHERE c.status <> 'rejected'
         AND NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'rule/' || r.id) ORDER BY r.seq`,
    )
    .all() as CurrentRow[];
  return rows.map(lexicalDoc);
}

/** One lexical index per connection (its vocabulary cache follows the writes of that connection). */
const lexicalIndexes = new WeakMap<Db, { key: string; index: LexicalIndex }>();

/**
 * The lexical index (`lex_*`, section 4.1) of a scope connection with the configured options of
 * `search.lexical`. Fills it from `current_version` when the file was never indexed (after migration
 * 0003) or was built with other content-relevant options.
 */
export function lexicalIndex(db: Db, options: LexicalOptions): LexicalIndex {
  const key = JSON.stringify(options);
  const cached = lexicalIndexes.get(db);
  if (cached?.key === key) return cached.index;
  const index = LexicalIndex.open(db, options, () => indexableDocs(db));
  lexicalIndexes.set(db, { key, index });
  return index;
}

/** Forgets the index of a connection, so its vocabulary cache holds no removed term (docs/redaction.md 4.2). */
export function dropLexicalIndex(db: Db): void {
  lexicalIndexes.delete(db);
}

/**
 * Replaces the search rows of a rule (`rule_fts` and the `lex_*` tables) with its current version
 * (section 4.1). Call inside the transaction that wrote the rule. Rejected and redacted rules end up
 * without rows.
 */
export function reindexRule(db: Db, ruleId: string, lexical: LexicalOptions): void {
  const current = db
    .prepare(`SELECT ${CURRENT_COLUMNS} FROM rule r JOIN current_version c ON c.rule_id = r.id WHERE r.id = ?`)
    .get(ruleId) as CurrentRow | undefined;
  if (current === undefined) throw new Error(`rule ${ruleId} has no version`);
  const index = lexicalIndex(db, lexical);
  // the rule's current version changed: stage b must not serve its old vector from the cache
  invalidateVectors(db);
  db.prepare("DELETE FROM rule_fts WHERE rowid = ?").run(current.seq);
  const redacted = db.prepare("SELECT 1 FROM redaction WHERE target = ?").get(`rule/${ruleId}`) !== undefined;
  if (current.status === "rejected" || redacted) {
    index.remove(current.seq);
    deleteRuleVectors(db, ruleId);
    return;
  }
  const row = ftsRow(current);
  db.prepare(
    "INSERT INTO rule_fts (rowid, keywords, statement, relations, quote, reading) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(current.seq, row.keywords, row.statement, row.relations, row.quote, readingText(current.reading));
  index.upsert(lexicalDoc(current));
}
