import type { Migration } from "../../migrate.js";

/**
 * The heads of each holder's journal as the host last took them (docs/architecture.md §16.18 4i-4a, D444): per holder and
 * `state_id` the greatest head of its outcomes and, apart, the greatest head of its hellos and polls, each its length in
 * lines and the SHA-256 of the last line, so the host sees a journal that stepped back (S1/R1). Apart, since the spool
 * sends an outcome decided before a later hello (R1 of the 4i-4a review). Instance-wide, since a holder's journal spans
 * its scopes; `src/sealed/holder-journal.ts` is the only writer. `seq` names the `state_id` the holder came with last (the
 * greatest). `behind_at` marks a head that stepped back; that `state_id` stays refused (d5). No length falls, a mark is
 * never lifted, no row goes.
 */
export const migration: Migration = {
  version: 45,
  sql: `
CREATE TABLE sealed_holder_journal (
  holder_id TEXT NOT NULL CHECK (typeof(holder_id) = 'text' AND length(holder_id) >= 1),
  state_id TEXT NOT NULL CHECK (length(state_id) = 32 AND state_id NOT GLOB '*[^0-9a-f]*'),
  outcome_lines INTEGER CHECK (outcome_lines IS NULL OR (typeof(outcome_lines) = 'integer' AND outcome_lines >= 0)),
  outcome_sha256 TEXT CHECK (outcome_sha256 IS NULL OR (length(outcome_sha256) = 64 AND outcome_sha256 NOT GLOB '*[^0-9a-f]*')),
  channel_lines INTEGER CHECK (channel_lines IS NULL OR (typeof(channel_lines) = 'integer' AND channel_lines >= 0)),
  channel_sha256 TEXT CHECK (channel_sha256 IS NULL OR (length(channel_sha256) = 64 AND channel_sha256 NOT GLOB '*[^0-9a-f]*')),
  seq INTEGER NOT NULL CHECK (typeof(seq) = 'integer' AND seq >= 1),
  behind_at TEXT CHECK (behind_at IS NULL OR behind_at GLOB '????-??-??T??:??:??*Z'),
  updated_at TEXT NOT NULL CHECK (updated_at GLOB '????-??-??T??:??:??*Z'),
  PRIMARY KEY (holder_id, state_id),
  CHECK ((outcome_lines IS NULL) = (outcome_sha256 IS NULL) AND (channel_lines IS NULL) = (channel_sha256 IS NULL)),
  CHECK (outcome_lines IS NOT NULL OR channel_lines IS NOT NULL)
);
CREATE TRIGGER sealed_holder_journal_no_step_back BEFORE UPDATE ON sealed_holder_journal
WHEN (OLD.outcome_lines IS NOT NULL AND (NEW.outcome_lines IS NULL OR NEW.outcome_lines < OLD.outcome_lines
        OR (NEW.outcome_lines = OLD.outcome_lines AND NEW.outcome_sha256 IS NOT OLD.outcome_sha256)))
  OR (OLD.channel_lines IS NOT NULL AND (NEW.channel_lines IS NULL OR NEW.channel_lines < OLD.channel_lines
        OR (NEW.channel_lines = OLD.channel_lines AND NEW.channel_sha256 IS NOT OLD.channel_sha256)))
BEGIN SELECT RAISE(ABORT, 'sealed-holder-journal-step-back'); END;
CREATE TRIGGER sealed_holder_journal_mark_stays BEFORE UPDATE ON sealed_holder_journal
WHEN OLD.behind_at IS NOT NULL AND NEW.behind_at IS NOT OLD.behind_at
BEGIN SELECT RAISE(ABORT, 'sealed-holder-journal-mark'); END;
CREATE TRIGGER sealed_holder_journal_key_stays BEFORE UPDATE ON sealed_holder_journal
WHEN NEW.holder_id IS NOT OLD.holder_id OR NEW.state_id IS NOT OLD.state_id
BEGIN SELECT RAISE(ABORT, 'sealed-holder-journal-key'); END;
CREATE TRIGGER sealed_holder_journal_no_delete BEFORE DELETE ON sealed_holder_journal BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
