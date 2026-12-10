import type { Migration } from "../../migrate.js";

/**
 * The pair key of every version (`statementKey`, D437) as an index, so one call of the standing discard policy (S4, §17.8)
 * reads every head and every partner of `two-sources` with the key of its proposal, as the approval rerun's whole-scope
 * read does (AM14, P-10703). The lexical search could not promise that: it cuts a long text to six key terms, codes and
 * units first, and its code and unit tokens tell "VDE-0100" from "VDE‑0100" and "11 kW" from "11  kW", which the key does
 * not. The key needs NFKC and a German lower case, which SQL lacks, so no trigger computes it: the reader keys every
 * version past `through_rowid` before it reads (`statement-keys.ts`). `rule_version` is append-only, so a row at or below
 * the mark is keyed for good; the stock, a restore and an import start at 0 and are keyed by the first call. `key_version`
 * names the version of the key the hashes were computed with (`STATEMENT_KEY_VERSION`; 0, none yet); another one keys anew.
 * Only the hash is stored; a tombstone of the rule or its source removes it (`DERIVED_PURGES`, `statement-keys`).
 */
export const migration: Migration = {
  version: 75,
  sql: `
CREATE TABLE statement_key (
  rule_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  key_hash TEXT NOT NULL,
  PRIMARY KEY (rule_id, version)
) WITHOUT ROWID;
CREATE INDEX statement_key_hash ON statement_key (key_hash);
CREATE TABLE statement_key_mark (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), through_rowid INTEGER NOT NULL, key_version INTEGER NOT NULL);
INSERT INTO statement_key_mark (singleton, through_rowid, key_version) VALUES (1, 0, 0);
`,
};
