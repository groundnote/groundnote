import type { Migration } from "../../migrate.js";

/**
 * The nightly quality run (docs/memory.md §10). `quality_run` and `quality_metric` hold numbers and
 * names of metrics only, never a case or a statement, and grow append-only. `quality_gate` is the
 * current state `QualityGatePort` answers from; a run replaces what it measured.
 */
export const migration: Migration = {
  version: 23,
  sql: `
CREATE TABLE quality_run (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  fingerprint TEXT CHECK (fingerprint IS NULL OR (length(fingerprint) = 64 AND fingerprint NOT GLOB '*[^0-9a-f]*')),
  outcome TEXT NOT NULL CHECK (outcome IN ('green','red','incomplete')),
  cases INTEGER NOT NULL CHECK (cases >= 0),
  started_at TEXT NOT NULL CHECK (started_at GLOB '????-??-??T??:??:??*Z'),
  finished_at TEXT NOT NULL CHECK (finished_at GLOB '????-??-??T??:??:??*Z'));
CREATE INDEX quality_run_scope ON quality_run (scope, id);

CREATE TABLE quality_metric (
  run_id INTEGER NOT NULL REFERENCES quality_run(id),
  metric TEXT NOT NULL CHECK (metric NOT GLOB '*[^a-z0-9_]*'),
  kind TEXT NOT NULL DEFAULT '' CHECK (kind NOT GLOB '*[^a-z]*'),
  status TEXT NOT NULL CHECK (status IN ('green','red','unmeasured','reported')),
  numerator INTEGER NOT NULL CHECK (numerator >= 0),
  denominator INTEGER NOT NULL CHECK (denominator >= 0),
  PRIMARY KEY (run_id, metric, kind)) WITHOUT ROWID;

CREATE TABLE quality_gate (
  scope TEXT NOT NULL,
  metric TEXT NOT NULL CHECK (metric NOT GLOB '*[^a-z0-9_]*'),
  kind TEXT NOT NULL DEFAULT '' CHECK (kind NOT GLOB '*[^a-z]*'),
  effect TEXT NOT NULL CHECK (effect IN ('kind','proactive','report')),
  since TEXT NOT NULL CHECK (since GLOB '????-??-??T??:??:??*Z'),
  CHECK ((effect = 'kind') = (kind <> '')),
  PRIMARY KEY (scope, metric, kind, effect)) WITHOUT ROWID;

CREATE TRIGGER quality_run_no_update BEFORE UPDATE ON quality_run BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER quality_run_no_delete BEFORE DELETE ON quality_run BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER quality_metric_no_update BEFORE UPDATE ON quality_metric BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER quality_metric_no_delete BEFORE DELETE ON quality_metric BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
