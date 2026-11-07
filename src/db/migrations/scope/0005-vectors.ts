import type { Migration } from "../../migrate.js";

/**
 * Stage b vectors in the scope file (docs/search/stages-b-c.md §6.1). Derived data, rebuilt from
 * `rule_version` at any time: no append-only trigger, not exported. Number 0005 because 0004 is
 * taken by the approval modes, which merge first.
 */
export const migration: Migration = {
  version: 5,
  sql: `
CREATE TABLE vec_rule (
  seq INTEGER NOT NULL REFERENCES rule(seq),
  version INTEGER NOT NULL CHECK (version >= 1),
  model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 64),
  dims INTEGER NOT NULL CHECK (dims BETWEEN 1 AND 8192),
  text_sha256 TEXT NOT NULL CHECK (length(text_sha256) = 64),
  vector BLOB NOT NULL CHECK (length(vector) = dims * 4),
  embedded_at TEXT NOT NULL CHECK (embedded_at GLOB '????-??-??T??:??:??*Z'),
  PRIMARY KEY (seq, version));
CREATE INDEX vec_rule_model ON vec_rule (model, dims);
`,
};
