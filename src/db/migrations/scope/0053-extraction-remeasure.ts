import type { Migration } from "../../migrate.js";

/**
 * Windows of 60 000 characters instead of 20 000 (D447): the need of an open job was measured on the old windows and
 * would hold it longer than it needs. Every open job loses its need, so `measureOpen` measures it again before the next
 * claim; a job waiting as `job-limit` is queued again, and `holdOverJobLimit` holds it once more with its new need if
 * the limit still cannot carry it. A claimed or batched job keeps its need and the bounds of its claim frames.
 */
export const migration: Migration = {
  version: 53,
  sql: `
UPDATE extraction_job SET state = 'queued', outcome = NULL WHERE state = 'budget' AND json_extract(outcome, '$.reason') = 'job-limit';
UPDATE extraction_job SET need_tokens = NULL, windows = NULL WHERE state IN ('queued','retry_wait','budget');
`,
};
