import type { Migration } from "../../migrate.js";

/**
 * What a job needs, measured at its claim before the first call (D436): the estimated tokens of all its windows and
 * their count. Written only by `ExtractionService.prepare` (`recordNeed`); NULL for a job before 0045 or never
 * claimed: unknown, not 0. The booked cost stays in `extraction_usage`.
 */
export const migration: Migration = {
  version: 45,
  sql: `
ALTER TABLE extraction_job ADD COLUMN need_tokens INTEGER CHECK (need_tokens IS NULL OR need_tokens >= 0);
ALTER TABLE extraction_job ADD COLUMN windows INTEGER CHECK (windows IS NULL OR windows >= 0);
`,
};
