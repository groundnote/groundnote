import type { Migration } from "../../migrate.js";

/**
 * The handoff ledger (docs/memory.md §7): written before the first attempt, because ClickUp's task
 * creation has no idempotency key, and by `POST /v1/handoff/report` for a foreign task writer. One row
 * per commitment, keyed by `handoffKey()`; no statement, quote or name, only refs and states. A foreign
 * task holds at most one commitment.
 */
export const migration: Migration = {
  version: 24,
  sql: `
CREATE TABLE outbound_log (
  key TEXT PRIMARY KEY CHECK (key GLOB 'groundnote:*' AND length(key) <= 300),
  connector TEXT NOT NULL CHECK (length(connector) BETWEEN 1 AND 40),
  system TEXT NOT NULL CHECK (length(system) BETWEEN 2 AND 32 AND system NOT GLOB '*[^a-z0-9-]*'),
  entry TEXT NOT NULL CHECK (entry GLOB 'rule/*'),
  state TEXT NOT NULL CHECK (state IN ('pending','created','failed')),
  external_ref TEXT CHECK (external_ref IS NULL OR (length(external_ref) BETWEEN 1 AND 200 AND external_ref NOT GLOB '*[^A-Za-z0-9._:-]*')),
  attempts INTEGER NOT NULL CHECK (attempts >= 0),
  updated_at TEXT NOT NULL CHECK (updated_at GLOB '????-??-??T??:??:??*Z'),
  CHECK ((state = 'created') = (external_ref IS NOT NULL))) WITHOUT ROWID;
CREATE UNIQUE INDEX outbound_log_task ON outbound_log(system, external_ref) WHERE external_ref IS NOT NULL;
`,
};
