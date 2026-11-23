import type { Migration } from "../../migrate.js";

/**
 * The approval rejudge (D470, #434 part B): the quote-support judge asked again, on the operator's call, for an open
 * proposal of the extraction that carries the kept exception `quote-support`. `quote_rejudge` keeps each answer of a
 * judge call for the rule's version and the source version whose window it saw. One answer other than `failed` per such
 * pair is final (`quote_rejudge_final`): the judge is drawn once per pair, never until it says `supported`; only a
 * `failed` is asked again, and a newer version of either needs the judge again. `quote_rejudge_run` keeps one row per
 * finished run with its counts and the reason it halted, which `doctor` shows. Ids, enums, counts and times only, no
 * text; append-only.
 */
export const migration: Migration = {
  version: 69,
  sql: `
CREATE TABLE quote_rejudge (
  seq INTEGER PRIMARY KEY,
  rule_id TEXT NOT NULL,
  rule_version INTEGER NOT NULL CHECK (rule_version >= 1),
  source_version INTEGER NOT NULL CHECK (source_version >= 1),
  window_from TEXT NOT NULL CHECK (window_from IN ('segments', 'excerpt', 'quote')),
  verdict TEXT NOT NULL CHECK (verdict IN ('supported', 'partial', 'unsupported', 'failed')),
  judged_at TEXT NOT NULL CHECK (judged_at GLOB '????-??-??T??:??:??*Z'),
  FOREIGN KEY (rule_id, rule_version) REFERENCES rule_version(rule_id, version));
CREATE INDEX quote_rejudge_rule ON quote_rejudge(rule_id, seq);
CREATE UNIQUE INDEX quote_rejudge_final ON quote_rejudge(rule_id, rule_version, source_version) WHERE verdict <> 'failed';
CREATE INDEX quote_rejudge_judged ON quote_rejudge(judged_at);
CREATE TRIGGER quote_rejudge_no_update BEFORE UPDATE ON quote_rejudge BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER quote_rejudge_no_delete BEFORE DELETE ON quote_rejudge BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TABLE quote_rejudge_run (
  id INTEGER PRIMARY KEY,
  finished_at TEXT NOT NULL CHECK (finished_at GLOB '????-??-??T??:??:??*Z'),
  after_seq INTEGER NOT NULL CHECK (after_seq >= 0),
  examined INTEGER NOT NULL CHECK (examined >= 0),
  judged INTEGER NOT NULL CHECK (judged >= 0 AND judged <= examined),
  supported INTEGER NOT NULL CHECK (supported >= 0 AND supported <= judged),
  halted TEXT CHECK (halted IS NULL OR halted IN ('daily-limit', 'budget-half', 'budget', 'judge-pending', 'support-off')));
CREATE TRIGGER quote_rejudge_run_no_update BEFORE UPDATE ON quote_rejudge_run BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER quote_rejudge_run_no_delete BEFORE DELETE ON quote_rejudge_run BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
