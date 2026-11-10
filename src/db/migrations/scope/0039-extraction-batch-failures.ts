import type { Migration } from "../../migrate.js";

/**
 * A batch step that fails for good must not stay silent (D415): `extraction_batch` counts the failed steps of a row in a
 * row (`failures`, reset by a step that holds) and keeps the last one's class or code (`last_error`, never a message
 * with values). The batch runner gives a row up after one more failed step past `BATCH_STEP_FAILURES_GIVE_UP`,
 * `doctor` fails from `BATCH_STEP_FAILURES_FAIL`. Stored rows start at 0 without an error. SQLite adds a column with its
 * CHECK in place.
 */
export const migration: Migration = {
  version: 39,
  sql: `
ALTER TABLE extraction_batch ADD COLUMN failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0);
ALTER TABLE extraction_batch ADD COLUMN last_error TEXT CHECK (last_error IS NULL OR length(last_error) <= 100);
`,
};
