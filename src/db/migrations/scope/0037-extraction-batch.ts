import type { Migration } from "../../migrate.js";

const COPIED =
  "seq, id, source_id, source_version, profile_hash, state, attempts, invalid_attempts, next_attempt_at, runner, lease_sha256, lease_until, remedy, outcome, over_volume, created_at, updated_at, rejected_code, rejected_ruleset";

const ISO = "GLOB '????-??-??T??:??:??*Z'";

/**
 * The state of the Message Batches lane (D415), without behaviour yet: a job gets its lane (`live`, the single claim;
 * `batch`, the batch runner while batch is on for the scope) and, while a batch holds it, the state `batched` with the
 * batch it waits in. `extraction_batch` is one submission of a scope: ids, counts and the reservation, no text (D312).
 * Every stored job is `live`, as every job so far was claimed one by one. SQLite cannot change a CHECK in place, so
 * `extraction_job` is copied out, dropped and created again under its name as in 0034; claim, usage and entry
 * reference it, so the check of their keys waits for the commit.
 */
export const migration: Migration = {
  version: 37,
  sql: `
PRAGMA defer_foreign_keys = ON;

CREATE TABLE extraction_batch (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64),
  provider_id TEXT UNIQUE CHECK (provider_id IS NULL OR length(provider_id) BETWEEN 1 AND 200),
  state TEXT NOT NULL CHECK (state IN ('submitting','in_progress','canceling','ended','collected','deleted','lost')),
  requests INTEGER NOT NULL CHECK (requests BETWEEN 1 AND 100000),
  reserved_usd REAL NOT NULL CHECK (reserved_usd >= 0),
  submitted_at TEXT NOT NULL CHECK (submitted_at ${ISO}),
  expires_at TEXT CHECK (expires_at IS NULL OR expires_at ${ISO}),
  ended_at TEXT CHECK (ended_at IS NULL OR ended_at ${ISO}),
  CHECK (state IN ('submitting','lost') OR provider_id IS NOT NULL),
  CHECK (state NOT IN ('ended','collected','deleted') OR ended_at IS NOT NULL));

CREATE TABLE extraction_job_rebuild AS SELECT ${COPIED} FROM extraction_job;
DROP TABLE extraction_job;
CREATE TABLE extraction_job (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  source_id TEXT NOT NULL REFERENCES source(id),
  source_version INTEGER NOT NULL CHECK (source_version >= 1),
  profile_hash TEXT NOT NULL CHECK (length(profile_hash) = 64 AND profile_hash NOT GLOB '*[^0-9a-f]*'),
  state TEXT NOT NULL CHECK (state IN ('queued','claimed','batched','retry_wait','budget','done','empty','skipped','failed','rejected_output')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  invalid_attempts INTEGER NOT NULL DEFAULT 0 CHECK (invalid_attempts >= 0),
  next_attempt_at TEXT,
  runner TEXT,
  lease_sha256 TEXT CHECK (lease_sha256 IS NULL OR length(lease_sha256) = 64),
  lease_until TEXT,
  remedy TEXT CHECK (remedy IS NULL OR length(remedy) BETWEEN 1 AND 4000),
  outcome TEXT CHECK (outcome IS NULL OR json_valid(outcome)),
  over_volume INTEGER NOT NULL DEFAULT 0 CHECK (over_volume IN (0,1)),
  created_at TEXT NOT NULL CHECK (created_at ${ISO}),
  updated_at TEXT NOT NULL CHECK (updated_at ${ISO}),
  rejected_code TEXT CHECK (rejected_code IN ('secret-detected','intake-refused','identity-held','over-hard-limit','invalid-output')),
  rejected_ruleset TEXT CHECK (rejected_ruleset IS NULL OR (rejected_ruleset GLOB 'r[1-9]*' AND substr(rejected_ruleset, 2) NOT GLOB '*[^0-9]*')),
  lane TEXT NOT NULL DEFAULT 'live' CHECK (lane IN ('live','batch')),
  batch_id TEXT REFERENCES extraction_batch(id),
  UNIQUE (source_id, source_version, profile_hash),
  CHECK ((state = 'claimed') = (lease_sha256 IS NOT NULL AND lease_until IS NOT NULL)),
  CHECK ((state = 'retry_wait') = (next_attempt_at IS NOT NULL)),
  CHECK ((state IN ('done','empty','skipped','failed','rejected_output','budget')) = (outcome IS NOT NULL)),
  CHECK ((state = 'rejected_output') = (rejected_code IS NOT NULL)),
  CHECK (rejected_ruleset IS NULL OR rejected_code IS NOT NULL),
  CHECK (state <> 'batched' OR (lane = 'batch' AND batch_id IS NOT NULL)));
INSERT INTO extraction_job (${COPIED}, lane, batch_id)
  SELECT ${COPIED}, 'live', NULL FROM extraction_job_rebuild ORDER BY seq;
DROP TABLE extraction_job_rebuild;
CREATE INDEX extraction_job_open ON extraction_job (state, next_attempt_at) WHERE state IN ('queued','claimed','retry_wait','budget');
CREATE INDEX extraction_job_rejected ON extraction_job (profile_hash, rejected_code) WHERE state = 'rejected_output';
CREATE INDEX extraction_job_batch ON extraction_job (batch_id) WHERE batch_id IS NOT NULL;
`,
};
