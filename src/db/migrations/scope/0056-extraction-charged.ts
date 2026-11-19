import type { Migration } from "../../migrate.js";

/**
 * What a usage row counts against the grant and `max_tokens_per_job` of its job (D449): cache reads and writes at their
 * price over the input price, booked with the row. A row booked before counted every token in full, so that is its
 * charge; the append-only trigger steps aside for this one fill and is set again as 0017 wrote it.
 */
export const migration: Migration = {
  version: 56,
  sql: `
ALTER TABLE extraction_usage ADD COLUMN charged_tokens INTEGER NOT NULL DEFAULT 0 CHECK (charged_tokens >= 0);
DROP TRIGGER extraction_usage_append_only;
UPDATE extraction_usage SET charged_tokens = input_tokens + output_tokens;
CREATE TRIGGER extraction_usage_append_only BEFORE UPDATE ON extraction_usage BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
