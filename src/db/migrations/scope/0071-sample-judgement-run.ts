import type { Migration } from "../../migrate.js";

/**
 * The external sample judge (D490): a runner outside the service fetches the open items of the weekly sample and delivers
 * one judgement per item and call. `run` is the runner's id of its run, fresh per run; a delivery repeated after a lost
 * answer finds its row by `(run, sample_id, rule_id)` and stores nothing a second time. Rows of D479 keep `run` NULL.
 * Additive: the append-only triggers of 0070 stay, and `auto_sample_judgement_final` still keeps one final judgement per
 * item. `auto_sample_judge_run` keeps its rows and gets no writer any more: a run's counts are read from its stored rows.
 */
export const migration: Migration = {
  version: 71,
  sql: `
ALTER TABLE auto_sample_judgement ADD COLUMN run TEXT CHECK (run IS NULL OR (length(run) BETWEEN 8 AND 64 AND run NOT GLOB '*[^A-Za-z0-9_-]*'));
CREATE UNIQUE INDEX auto_sample_judgement_run ON auto_sample_judgement(run, sample_id, rule_id) WHERE run IS NOT NULL;
`,
};
