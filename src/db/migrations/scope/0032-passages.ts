import type { Migration } from "../../migrate.js";

/**
 * Passages of a source (D403): the current version of a Notion page cut into searchable pieces, one heading
 * section each, split near 900 characters. All of it is derived from `source_segment` and
 * `source_version_segment`, rebuilt from them at any time, purged with the source and never exported.
 * `passage.seq` is the rowid of the `lex_passage_*` rows and the key of `vec_passage`; it changes with every
 * re-index and never leaves the file. The lexical tables are `PASSAGE_LEXICAL_SCHEMA`
 * (src/search/lexical/schema.ts), stored here as a literal.
 */
export const migration: Migration = {
  version: 32,
  sql: `
CREATE TABLE passage (
  seq INTEGER PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES source(id),
  version INTEGER NOT NULL CHECK (version >= 1),
  passage_no INTEGER NOT NULL CHECK (passage_no >= 1),
  title TEXT NOT NULL,
  heading_path TEXT CHECK (heading_path IS NULL OR (json_valid(heading_path) AND json_type(heading_path) = 'array')),
  seg_from INTEGER NOT NULL CHECK (seg_from >= 1),
  seg_to INTEGER NOT NULL CHECK (seg_to >= seg_from),
  text TEXT NOT NULL CHECK (length(text) > 0),
  text_sha256 TEXT NOT NULL CHECK (length(text_sha256) = 64),
  edited_at TEXT NOT NULL CHECK (edited_at GLOB '????-??-??T??:??:??*Z'),
  UNIQUE (source_id, version, passage_no));
CREATE INDEX passage_source ON passage (source_id);

CREATE VIRTUAL TABLE lex_passage_word USING fts5(keywords, statement, relations, quote, reading,
  tokenize = 'unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE lex_passage_stem USING fts5(keywords, statement, relations, quote, reading,
  tokenize = 'unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE lex_passage_tri USING fts5(body, tokenize = 'trigram remove_diacritics 1');
CREATE VIRTUAL TABLE lex_passage_word_vocab USING fts5vocab(lex_passage_word, 'row');
CREATE VIRTUAL TABLE lex_passage_stem_vocab USING fts5vocab(lex_passage_stem, 'row');
-- as every FTS5 table of the file (0006): a deleted row leaves no text in the index pages
INSERT INTO lex_passage_word(lex_passage_word, rank) VALUES('secure-delete', 1);
INSERT INTO lex_passage_stem(lex_passage_stem, rank) VALUES('secure-delete', 1);
INSERT INTO lex_passage_tri(lex_passage_tri, rank) VALUES('secure-delete', 1);
CREATE TABLE lex_passage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE lex_passage_doc (
  seq INTEGER PRIMARY KEY,
  status TEXT NOT NULL CHECK (status = 'confirmed'),
  valid_from TEXT NOT NULL,
  valid_until TEXT CHECK (valid_until IS NULL));

CREATE TABLE vec_passage (
  seq INTEGER PRIMARY KEY REFERENCES passage(seq),
  model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 64),
  dims INTEGER NOT NULL CHECK (dims BETWEEN 1 AND 8192),
  text_sha256 TEXT NOT NULL CHECK (length(text_sha256) = 64),
  vector BLOB NOT NULL CHECK (length(vector) = dims * 4),
  embedded_at TEXT NOT NULL CHECK (embedded_at GLOB '????-??-??T??:??:??*Z'));
CREATE INDEX vec_passage_model ON vec_passage (model, dims);
`,
};
