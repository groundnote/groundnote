import type { Migration } from "../../migrate.js";

/**
 * What a job needs, measured before its first call (D436): the estimated tokens of all its windows with one retry of the
 * largest, and their count. Written only through `recordNeed`, by the claim's estimate from the text and by
 * `ExtractionService.prepare` from the rendered prompts; NULL for a job not measured yet: unknown, not 0. A claim
 * reserves by it. The booked cost stays in `extraction_usage`.
 */
export const migration: Migration = {
  version: 45,
  sql: `
ALTER TABLE extraction_job ADD COLUMN need_tokens INTEGER CHECK (need_tokens IS NULL OR need_tokens >= 0);
ALTER TABLE extraction_job ADD COLUMN windows INTEGER CHECK (windows IS NULL OR windows >= 0);
`,
};
