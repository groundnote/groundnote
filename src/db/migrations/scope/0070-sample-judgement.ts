import type { Migration } from "../../migrate.js";

/**
 * The sample judge (D479, measure only): a model call without tools that classifies an item of the weekly sample against
 * its stored source. `auto_sample_judgement` keeps each judgement: the class, its fixed reason and, for `advert` and a
 * `wrong` other than `not-stated`, the evidence the code found in the source version it judged, as a position (the field,
 * for `text` the segment `n` or null, and `[start, end)` in UTF-16 code units), never the model's text. One judgement other
 * than `failed` per item is final (`auto_sample_judgement_final`); only a `failed` is asked again.
 * `auto_sample_judge_run` keeps one row per finished run with its counts and the reason it halted. Ids, enums, counts,
 * positions and times only; append-only; single writer `src/decision/policy/sample-judge.ts`. Nothing here is read by
 * the brake (`brakeOf`).
 */
export const migration: Migration = {
  version: 70,
  sql: `
CREATE TABLE auto_sample_judgement (
  seq INTEGER PRIMARY KEY,
  sample_id INTEGER NOT NULL,
  rule_id TEXT NOT NULL,
  source_version INTEGER NOT NULL CHECK (source_version >= 1),
  verdict TEXT NOT NULL CHECK (verdict IN ('right', 'wrong', 'advert', 'worthless', 'failed')),
  reason TEXT NOT NULL CHECK (
    (verdict = 'right' AND reason = 'stated')
    OR (verdict = 'wrong' AND reason IN ('contradicted', 'not-stated', 'misread'))
    OR (verdict = 'advert' AND reason IN ('advertising', 'circular'))
    OR (verdict = 'worthless' AND reason IN ('snapshot', 'boilerplate', 'test-message', 'expiring-link', 'undated-current'))
    OR (verdict = 'failed' AND reason IN ('evidence-unchecked', 'answer-invalid', 'judge-failed'))),
  evidence_field TEXT CHECK (evidence_field IS NULL OR evidence_field IN ('text', 'sender', 'title', 'occurred_at')),
  evidence_segment INTEGER CHECK (evidence_segment IS NULL OR evidence_segment >= 0),
  evidence_start INTEGER CHECK (evidence_start IS NULL OR evidence_start >= 0),
  evidence_end INTEGER CHECK (evidence_end IS NULL OR evidence_end > evidence_start),
  judged_at TEXT NOT NULL CHECK (judged_at GLOB '????-??-??T??:??:??*Z'),
  CHECK ((verdict = 'advert' OR (verdict = 'wrong' AND reason <> 'not-stated')) = (evidence_field IS NOT NULL)),
  CHECK ((evidence_field IS NULL) = (evidence_start IS NULL) AND (evidence_field IS NULL) = (evidence_end IS NULL)),
  CHECK (evidence_segment IS NULL OR (evidence_field IS NOT NULL AND evidence_field = 'text')),
  FOREIGN KEY (sample_id, rule_id) REFERENCES auto_sample_item(sample_id, rule_id));
CREATE INDEX auto_sample_judgement_item ON auto_sample_judgement(sample_id, rule_id, seq);
CREATE UNIQUE INDEX auto_sample_judgement_final ON auto_sample_judgement(sample_id, rule_id) WHERE verdict <> 'failed';
CREATE INDEX auto_sample_judgement_judged ON auto_sample_judgement(judged_at);
CREATE TRIGGER auto_sample_judgement_no_update BEFORE UPDATE ON auto_sample_judgement BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER auto_sample_judgement_no_delete BEFORE DELETE ON auto_sample_judgement BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TABLE auto_sample_judge_run (
  id INTEGER PRIMARY KEY,
  finished_at TEXT NOT NULL CHECK (finished_at GLOB '????-??-??T??:??:??*Z'),
  examined INTEGER NOT NULL CHECK (examined >= 0),
  judged INTEGER NOT NULL CHECK (judged >= 0 AND judged <= examined),
  failed INTEGER NOT NULL CHECK (failed >= 0 AND failed <= judged),
  halted TEXT CHECK (halted IS NULL OR halted IN ('judge-off', 'daily-limit', 'budget')));
CREATE TRIGGER auto_sample_judge_run_no_update BEFORE UPDATE ON auto_sample_judge_run BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER auto_sample_judge_run_no_delete BEFORE DELETE ON auto_sample_judge_run BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
