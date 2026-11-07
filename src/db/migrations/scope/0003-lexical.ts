import type { Migration } from "../../migrate.js";

/**
 * Tables of the lexical stage a (section 4.1), next to `rule_fts`; rowid = `rule.seq`. Derived data:
 * the first search or write after this migration fills them from `current_version`. Must stay equal
 * to `LEXICAL_SCHEMA` of `src/search/lexical/schema.ts` (checked by test/db/scope-schema.test.ts).
 */
export const migration: Migration = {
  version: 3,
  sql: `
CREATE VIRTUAL TABLE lex_word USING fts5(keywords, statement, relations, quote,
  tokenize = 'unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE lex_stem USING fts5(keywords, statement, relations, quote,
  tokenize = 'unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE lex_tri USING fts5(body, tokenize = 'trigram remove_diacritics 1');
CREATE VIRTUAL TABLE lex_word_vocab USING fts5vocab(lex_word, 'row');
CREATE VIRTUAL TABLE lex_stem_vocab USING fts5vocab(lex_stem, 'row');
CREATE TABLE lex_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE lex_doc (
  seq INTEGER PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('proposed','confirmed','superseded')),
  valid_from TEXT NOT NULL,
  valid_until TEXT);
`,
};
