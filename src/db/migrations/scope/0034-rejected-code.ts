import type { Migration } from "../../migrate.js";

const COPIED =
  "seq, id, source_id, source_version, profile_hash, state, attempts, invalid_attempts, next_attempt_at, runner, lease_sha256, lease_until, remedy, outcome, over_volume, created_at, updated_at";

/** One issue of the stored outcome that matches `pattern`; the issues were written by code from codes only (D312). */
const issue = (pattern: string): string => `EXISTS (SELECT 1 FROM json_each(outcome, '$.issues') WHERE value LIKE '${pattern}')`;

/**
 * A rejection gets its code and the ruleset it ended under as columns (D411), so a new ruleset queues again
 * exactly the jobs its secret scan ended instead of re-extracting every version. The code of a stored rejection
 * is derived once from its issues, first match wins, and the derivation is total; the ruleset stays NULL here.
 * `profile_hash` no longer holds the ruleset: the hash cannot be recomputed in SQL, so the open of the file rewrites
 * it right after the migrations (`afterMigrate`, `rehashProfiles`) while the one row of `extraction_rehash` stands. Claim, usage and entry reference the table,
 * so the table is copied out, dropped and created
 * again under its name, and the check of their keys waits for the commit, as in 0012.
 */
export const migration: Migration = {
  version: 34,
  sql: `
PRAGMA defer_foreign_keys = ON;

CREATE TABLE extraction_job_rebuild AS SELECT ${COPIED},
    CASE
      WHEN state <> 'rejected_output' THEN NULL
      WHEN ${issue("entries: refused by intake (secret-detected)")} THEN 'secret-detected'
      WHEN ${issue("%")} AND NOT EXISTS (SELECT 1 FROM json_each(outcome, '$.issues') WHERE value <> 'entries: refused by intake (identity-conflict)') THEN 'identity-held'
      WHEN ${issue("entries: refused by intake (%")} THEN 'intake-refused'
      WHEN ${issue("entries: % over the hard limit of %")} THEN 'over-hard-limit'
      ELSE 'invalid-output'
    END AS rejected_code
  FROM extraction_job;
DROP TABLE extraction_job;
CREATE TABLE extraction_job (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  source_id TEXT NOT NULL REFERENCES source(id),
  source_version INTEGER NOT NULL CHECK (source_version >= 1),
  profile_hash TEXT NOT NULL CHECK (length(profile_hash) = 64 AND profile_hash NOT GLOB '*[^0-9a-f]*'),
  state TEXT NOT NULL CHECK (state IN ('queued','claimed','retry_wait','budget','done','empty','skipped','failed','rejected_output')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  invalid_attempts INTEGER NOT NULL DEFAULT 0 CHECK (invalid_attempts >= 0),
  next_attempt_at TEXT,
  runner TEXT,
  lease_sha256 TEXT CHECK (lease_sha256 IS NULL OR length(lease_sha256) = 64),
  lease_until TEXT,
  remedy TEXT CHECK (remedy IS NULL OR length(remedy) BETWEEN 1 AND 4000),
  outcome TEXT CHECK (outcome IS NULL OR json_valid(outcome)),
  over_volume INTEGER NOT NULL DEFAULT 0 CHECK (over_volume IN (0,1)),
  created_at TEXT NOT NULL CHECK (created_at GLOB '????-??-??T??:??:??*Z'),
  updated_at TEXT NOT NULL CHECK (updated_at GLOB '????-??-??T??:??:??*Z'),
  rejected_code TEXT CHECK (rejected_code IN ('secret-detected','intake-refused','identity-held','over-hard-limit','invalid-output')),
  rejected_ruleset TEXT CHECK (rejected_ruleset IS NULL OR (rejected_ruleset GLOB 'r[1-9]*' AND substr(rejected_ruleset, 2) NOT GLOB '*[^0-9]*')),
  UNIQUE (source_id, source_version, profile_hash),
  CHECK ((state = 'claimed') = (lease_sha256 IS NOT NULL AND lease_until IS NOT NULL)),
  CHECK ((state = 'retry_wait') = (next_attempt_at IS NOT NULL)),
  CHECK ((state IN ('done','empty','skipped','failed','rejected_output','budget')) = (outcome IS NOT NULL)),
  CHECK ((state = 'rejected_output') = (rejected_code IS NOT NULL)),
  CHECK (rejected_ruleset IS NULL OR rejected_code IS NOT NULL));
INSERT INTO extraction_job (${COPIED}, rejected_code, rejected_ruleset)
  SELECT ${COPIED}, rejected_code, NULL FROM extraction_job_rebuild ORDER BY seq;
DROP TABLE extraction_job_rebuild;
CREATE INDEX extraction_job_open ON extraction_job (state, next_attempt_at) WHERE state IN ('queued','claimed','retry_wait','budget');
CREATE INDEX extraction_job_rejected ON extraction_job (profile_hash, rejected_code) WHERE state = 'rejected_output';

CREATE TABLE extraction_rehash (singleton INTEGER PRIMARY KEY CHECK (singleton = 1));
INSERT INTO extraction_rehash (singleton) VALUES (1);
`,
};
