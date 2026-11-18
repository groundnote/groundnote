import type { Migration } from "../../migrate.js";

/**
 * The proof of a `sent` sighting (architecture.md §17.3, §17.9 S2, E-008 V7a). Every `sent` sighting written from now on
 * names how the provider proved the folder; a sighting of 0055 has none (`NULL`) and never counts for the ground
 * `operator-self`, since it was written before any proof was asked. A `received` sighting needs none.
 */
export const migration: Migration = {
  version: 56,
  sql: `
ALTER TABLE source_sighting ADD COLUMN proof TEXT
  CHECK (proof IS NULL OR proof IN ('graph-folder','graph-delta','gmail-account','imap-special-use'));
CREATE TRIGGER source_sighting_sent_proven BEFORE INSERT ON source_sighting
WHEN (NEW.folder = 'sent') <> (NEW.proof IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'sighting-proof'); END;
`,
};
