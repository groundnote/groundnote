import type { Migration } from "../../migrate.js";

/**
 * Search stages a index the reading fields (docs/memory.md, "Reading fields"): `rule_fts`, `lex_word`
 * and `lex_stem` get a fifth column `reading`. FTS5 cannot add a column, so the tables are rebuilt.
 * `rule_fts` keeps its stored text and gets the reading of the current version, joined like
 * `readingText` of `src/search/semantic/text.ts` (context, questions in order, applies_when).
 * The `lex_*` tables are derived: they are emptied, and the first search or write fills them from
 * `current_version` (as after 0003). `rejected_fts` keeps four columns, it compares statements only.
 * Every new FTS5 table gets secure delete like 0006, and the vacuum after the commit removes the
 * freed pages of the old tables. The DDL must stay equal to `LEXICAL_SCHEMA` (scope-schema test).
 * Frozen once merged, so it imports nothing.
 */
export const migration: Migration = {
  version: 13,
  afterCommit: "vacuum",
  sql: `
CREATE TABLE rule_fts_0013 AS SELECT rowid AS seq, keywords, statement, relations, quote FROM rule_fts;
DROP TABLE rule_fts;
CREATE VIRTUAL TABLE rule_fts USING fts5(keywords, statement, relations, quote, reading,
  tokenize = 'unicode61 remove_diacritics 2');
INSERT INTO rule_fts(rule_fts, rank) VALUES('secure-delete', 1);
INSERT INTO rule_fts (rowid, keywords, statement, relations, quote, reading)
  SELECT f.seq, f.keywords, f.statement, f.relations, f.quote,
    trim(coalesce(json_extract(c.reading, '$.context.value') || ' ', '')
      || coalesce((SELECT group_concat(json_extract(q.value, '$.text'), ' ' ORDER BY q.key)
                     FROM json_each(c.reading, '$.questions.value') q) || ' ', '')
      || coalesce(json_extract(c.reading, '$.applies_when.value'), ''))
  FROM rule_fts_0013 f JOIN rule r ON r.seq = f.seq JOIN current_version c ON c.rule_id = r.id
  ORDER BY f.seq;
DROP TABLE rule_fts_0013;

DROP TABLE lex_word_vocab;
DROP TABLE lex_stem_vocab;
DROP TABLE lex_word;
DROP TABLE lex_stem;
CREATE VIRTUAL TABLE lex_word USING fts5(keywords, statement, relations, quote, reading,
  tokenize = 'unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE lex_stem USING fts5(keywords, statement, relations, quote, reading,
  tokenize = 'unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE lex_word_vocab USING fts5vocab(lex_word, 'row');
CREATE VIRTUAL TABLE lex_stem_vocab USING fts5vocab(lex_stem, 'row');
INSERT INTO lex_word(lex_word, rank) VALUES('secure-delete', 1);
INSERT INTO lex_stem(lex_stem, rank) VALUES('secure-delete', 1);
DELETE FROM lex_tri;
DELETE FROM lex_doc;
DELETE FROM lex_meta;
`,
};
