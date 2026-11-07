import type { Migration } from "../../migrate.js";

/**
 * Operational state of the feeders (docs/feeders.md §5.7): ids only, never content, so not append-only.
 * Counters of rejected events stay in memory: a table would let a forged request cause a write.
 */
export const migration: Migration = {
  version: 6,
  sql: `
CREATE TABLE feeder_job (
  seq INTEGER PRIMARY KEY,
  feeder TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('jamie-meeting','graph-mail','graph-chats','graph-chat-day','graph-lifecycle')),
  dedupe TEXT NOT NULL,
  locator TEXT NOT NULL CHECK (json_valid(locator)),
  scope TEXT, source_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('queued','waiting','stored','empty','unrouted','ambiguous','parse-failed','conflict','foreign-copy','failed')),
  code TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_try TEXT CHECK (next_try IS NULL OR next_try GLOB '????-??-??T??:??:??*Z'),
  created_at TEXT NOT NULL CHECK (created_at GLOB '????-??-??T??:??:??*Z'),
  updated_at TEXT NOT NULL CHECK (updated_at GLOB '????-??-??T??:??:??*Z'),
  UNIQUE (feeder, dedupe));
CREATE INDEX feeder_job_due ON feeder_job(state, next_try);

CREATE TABLE feeder_subscription (
  feeder TEXT NOT NULL, mailbox TEXT NOT NULL, folder TEXT NOT NULL CHECK (folder IN ('inbox','sentitems','chats')),
  subscription_id TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL CHECK (expires_at GLOB '????-??-??T??:??:??*Z'),
  renew_at TEXT NOT NULL CHECK (renew_at GLOB '????-??-??T??:??:??*Z'),
  state TEXT NOT NULL CHECK (state IN ('active','failing')), code TEXT,
  PRIMARY KEY (feeder, mailbox, folder));

CREATE TABLE feeder_watch (
  feeder TEXT NOT NULL, scope TEXT NOT NULL, source_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  stored_at TEXT NOT NULL CHECK (stored_at GLOB '????-??-??T??:??:??*Z'),
  next_check TEXT CHECK (next_check IS NULL OR next_check GLOB '????-??-??T??:??:??*Z'),
  step INTEGER NOT NULL CHECK (step BETWEEN 0 AND 3),
  last_sha TEXT NOT NULL CHECK (length(last_sha) = 64 AND last_sha NOT GLOB '*[^0-9a-f]*'),
  deleted_at TEXT CHECK (deleted_at IS NULL OR deleted_at GLOB '????-??-??T??:??:??*Z'),
  failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
  PRIMARY KEY (feeder, scope, source_id));
CREATE INDEX feeder_watch_due ON feeder_watch(next_check) WHERE next_check IS NOT NULL;

CREATE TABLE feeder_cursor (
  feeder TEXT NOT NULL, stream TEXT NOT NULL,
  at TEXT NOT NULL CHECK (at GLOB '????-??-??T??:??:??*Z'),
  PRIMARY KEY (feeder, stream));
`,
};
