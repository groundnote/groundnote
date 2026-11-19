import type { Migration } from "../../migrate.js";

/**
 * The form in which the feeder read the text of a `sent` mail (architecture.md §17.3, condition 5; E-008 V7b, security
 * review blocker 2): only a `plain` or `graph-text` form keeps the lines a reply marker needs. Every `sent` sighting
 * written from now on names it; one written before has none (`NULL`) and never carries the ground `operator-self`.
 */
export const migration: Migration = {
  version: 61,
  sql: `
ALTER TABLE source_sighting ADD COLUMN text_form TEXT
  CHECK (text_form IS NULL OR text_form IN ('plain','graph-text','html'));
CREATE TRIGGER source_sighting_sent_text_form BEFORE INSERT ON source_sighting
WHEN (NEW.folder = 'sent') <> (NEW.text_form IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'sighting-text-form'); END;
`,
};
