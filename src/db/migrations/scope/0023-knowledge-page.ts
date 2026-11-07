import type { Migration } from "../../migrate.js";

/**
 * The cache of the knowledge page (docs/memory.md §5): one row per entity, never backed up, exported or
 * read as a source. The deterministic part is rebuilt on every read, so the row holds what costs a model
 * call, the summary, under the hash of everything that went in. `knowledge_page_ref` names the entries
 * a cached page rests on: deleting one of them, as a redaction of that entry does, deletes the page.
 */
export const migration: Migration = {
  version: 23,
  sql: `
CREATE TABLE knowledge_page (
  entity TEXT PRIMARY KEY CHECK (entity GLOB 'entity/*'),
  input_hash TEXT NOT NULL CHECK (length(input_hash) = 64 AND input_hash NOT GLOB '*[^0-9a-f]*'),
  built_at TEXT NOT NULL CHECK (built_at GLOB '????-??-??T??:??:??*Z'),
  body TEXT NOT NULL CHECK (json_valid(body))) WITHOUT ROWID;
CREATE TABLE knowledge_page_ref (
  entity TEXT NOT NULL REFERENCES knowledge_page(entity) ON DELETE CASCADE,
  rule TEXT NOT NULL CHECK (rule GLOB 'rule/*' AND rule NOT GLOB '*@*'),
  PRIMARY KEY (entity, rule)) WITHOUT ROWID;
CREATE INDEX knowledge_page_ref_rule ON knowledge_page_ref(rule);
CREATE TRIGGER knowledge_page_ref_gone AFTER DELETE ON knowledge_page_ref BEGIN
  DELETE FROM knowledge_page WHERE entity = OLD.entity;
END;
`,
};
