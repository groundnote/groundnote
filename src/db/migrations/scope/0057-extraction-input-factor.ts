import type { Migration } from "../../migrate.js";

/**
 * The subscription runner's input is estimated by `EXTERNAL_INPUT_FACTOR` (D450): the need of an open job was measured
 * without it and would grant the job too little. As 0053: every open job loses its need, so `measureOpen` measures it
 * again before the next claim, and a job waiting as `job-limit` is queued again, held once more only if its new need is
 * still over the limit. A claimed or batched job keeps its need and the bounds of its claim frames.
 */
export const migration: Migration = {
  version: 57,
  sql: `
UPDATE extraction_job SET state = 'queued', outcome = NULL WHERE state = 'budget' AND json_extract(outcome, '$.reason') = 'job-limit';
UPDATE extraction_job SET need_tokens = NULL, windows = NULL WHERE state IN ('queued','retry_wait','budget');
`,
};
