/**
 * Tables of the lexical stage, kept next to core's `rule_fts` in the scope file. rowid = rule.seq.
 * They hold derived data only and can be dropped and rebuilt from `current_version` at any time.
 */
export const LEXICAL_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS lex_word USING fts5(keywords, statement, relations, quote, reading,
  tokenize = 'unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE IF NOT EXISTS lex_stem USING fts5(keywords, statement, relations, quote, reading,
  tokenize = 'unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE IF NOT EXISTS lex_tri USING fts5(body, tokenize = 'trigram remove_diacritics 1');
CREATE VIRTUAL TABLE IF NOT EXISTS lex_word_vocab USING fts5vocab(lex_word, 'row');
CREATE VIRTUAL TABLE IF NOT EXISTS lex_stem_vocab USING fts5vocab(lex_stem, 'row');
CREATE TABLE IF NOT EXISTS lex_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS lex_doc (
  seq INTEGER PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('proposed','confirmed','superseded')),
  valid_from TEXT NOT NULL,
  valid_until TEXT);
`;

export const LEXICAL_TABLES = ["lex_word", "lex_stem", "lex_tri", "lex_doc"] as const;

/** Bump when the analysis changes what is stored (lexicon, tokenization, code rules). */
export const ANALYZER_VERSION = 3;
