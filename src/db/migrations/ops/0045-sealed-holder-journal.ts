import type { Migration } from "../../migrate.js";

/**
 * The head of each holder's journal as the host last took it (docs/architecture.md §16.18 4i-4a, D444): per holder and
 * `state_id` the greatest length in lines and the SHA-256 of the last line, so the host sees a journal that stepped back
 * (S1/R1). Instance-wide, since a holder's journal spans its scopes; `src/sealed/holder-journal.ts` is the only writer.
 * `seq` names the `state_id` the holder came with last (the greatest), so every change of it is seen. `behind_at` marks a
 * head that stepped back; that `state_id` stays refused (d5). A length never falls, a mark is never lifted, no row goes.
 */
export const migration: Migration = {
  version: 45,
  sql: `
CREATE TABLE sealed_holder_journal (
  holder_id TEXT NOT NULL CHECK (typeof(holder_id) = 'text' AND length(holder_id) >= 1),
  state_id TEXT NOT NULL CHECK (length(state_id) = 32 AND state_id NOT GLOB '*[^0-9a-f]*'),
  lines INTEGER NOT NULL CHECK (typeof(lines) = 'integer' AND lines >= 0),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  seq INTEGER NOT NULL CHECK (typeof(seq) = 'integer' AND seq >= 1),
  behind_at TEXT CHECK (behind_at IS NULL OR behind_at GLOB '????-??-??T??:??:??*Z'),
  updated_at TEXT NOT NULL CHECK (updated_at GLOB '????-??-??T??:??:??*Z'),
  PRIMARY KEY (holder_id, state_id)
);
CREATE TRIGGER sealed_holder_journal_no_step_back BEFORE UPDATE ON sealed_holder_journal
WHEN NEW.lines < OLD.lines OR (NEW.lines = OLD.lines AND NEW.sha256 IS NOT OLD.sha256)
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
