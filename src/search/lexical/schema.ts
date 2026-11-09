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

/** The tables one lexical index works on: the rules' (`lex_*`) or the passages' (`lex_passage_*`, D403). */
export interface LexicalTableSet {
  schema: string;
  word: string;
  stem: string;
  tri: string;
  wordVocab: string;
  stemVocab: string;
  meta: string;
  doc: string;
}

export const RULE_TABLES: LexicalTableSet = {
  schema: LEXICAL_SCHEMA,
  word: "lex_word",
  stem: "lex_stem",
  tri: "lex_tri",
  wordVocab: "lex_word_vocab",
  stemVocab: "lex_stem_vocab",
  meta: "lex_meta",
  doc: "lex_doc",
};

/**
 * Same shape as the rules' tables, so passages have their own vocabulary and document count and cannot
 * move the IDF of the rule search. A row is always `confirmed`: a passage is the source's own text, it has
 * no proposal state, and it must be found by a default search.
 */
export const PASSAGE_LEXICAL_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS lex_passage_word USING fts5(keywords, statement, relations, quote, reading,
  tokenize = 'unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE IF NOT EXISTS lex_passage_stem USING fts5(keywords, statement, relations, quote, reading,
  tokenize = 'unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE IF NOT EXISTS lex_passage_tri USING fts5(body, tokenize = 'trigram remove_diacritics 1');
CREATE VIRTUAL TABLE IF NOT EXISTS lex_passage_word_vocab USING fts5vocab(lex_passage_word, 'row');
CREATE VIRTUAL TABLE IF NOT EXISTS lex_passage_stem_vocab USING fts5vocab(lex_passage_stem, 'row');
CREATE TABLE IF NOT EXISTS lex_passage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS lex_passage_doc (
  seq INTEGER PRIMARY KEY,
  status TEXT NOT NULL CHECK (status = 'confirmed'),
  valid_from TEXT NOT NULL,
  valid_until TEXT CHECK (valid_until IS NULL));
`;

export const PASSAGE_TABLES: LexicalTableSet = {
  schema: PASSAGE_LEXICAL_SCHEMA,
  word: "lex_passage_word",
  stem: "lex_passage_stem",
  tri: "lex_passage_tri",
  wordVocab: "lex_passage_word_vocab",
  stemVocab: "lex_passage_stem_vocab",
  meta: "lex_passage_meta",
  doc: "lex_passage_doc",
};

/** Bump when the analysis changes what is stored (lexicon, tokenization, code rules). */
export const ANALYZER_VERSION = 3;
