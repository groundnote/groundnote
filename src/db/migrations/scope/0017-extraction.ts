import type { Migration } from "../../migrate.js";

/**
 * Extraction jobs (docs/memory.md §2). One job per source version and profile, created in the writer's
 * transaction. No column holds source text: `remedy` and `outcome` are written by code from paths and
 * codes only, and a claim keeps refs and ids, never the pack itself (docs/memory/extraction.md, D312).
 * `extraction_claim` is derived: a tombstone on the source deletes it, and a result for that claim then
 * ends the job as `skipped(source-redacted)`.
 */
export const migration: Migration = {
  version: 17,
  sql: `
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
  UNIQUE (source_id, source_version, profile_hash),
  CHECK ((state = 'claimed') = (lease_sha256 IS NOT NULL AND lease_until IS NOT NULL)),
  CHECK ((state = 'retry_wait') = (next_attempt_at IS NOT NULL)),
  CHECK ((state IN ('done','empty','skipped','failed','rejected_output','budget')) = (outcome IS NOT NULL)));
CREATE INDEX extraction_job_open ON extraction_job (state, next_attempt_at) WHERE state IN ('queued','claimed','retry_wait','budget');

CREATE TABLE extraction_claim (
  job_id TEXT NOT NULL REFERENCES extraction_job(id),
  source_id TEXT NOT NULL REFERENCES source(id),
  window_index INTEGER NOT NULL CHECK (window_index >= 1),
  window_count INTEGER NOT NULL CHECK (window_count >= window_index),
  first_segment INTEGER NOT NULL CHECK (first_segment >= 1),
  last_segment INTEGER NOT NULL CHECK (last_segment >= first_segment),
  refs TEXT NOT NULL CHECK (json_valid(refs) AND json_type(refs) = 'array'),
  participants TEXT NOT NULL CHECK (json_valid(participants) AND json_type(participants) = 'array'),
  PRIMARY KEY (job_id, window_index)) WITHOUT ROWID;

CREATE TABLE extraction_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL REFERENCES extraction_job(id),
  month TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
  cost_usd REAL CHECK (cost_usd IS NULL OR cost_usd >= 0),
  at TEXT NOT NULL CHECK (at GLOB '????-??-??T??:??:??*Z'));
CREATE INDEX extraction_usage_month ON extraction_usage (month);
CREATE TRIGGER extraction_usage_append_only BEFORE UPDATE ON extraction_usage BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TABLE extraction_entry (
  job_id TEXT NOT NULL REFERENCES extraction_job(id),
  n INTEGER NOT NULL CHECK (n >= 1),
  kind TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('created','waiting','duplicate','refused','held')),
  ref TEXT,
  code TEXT,
  at TEXT NOT NULL CHECK (at GLOB '????-??-??T??:??:??*Z'),
  CHECK ((outcome IN ('created','waiting','duplicate')) = (ref IS NOT NULL)),
  CHECK ((outcome IN ('refused','held')) = (code IS NOT NULL)),
  PRIMARY KEY (job_id, n)) WITHOUT ROWID;
`,
};
