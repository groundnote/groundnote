import type { Migration } from "../../migrate.js";

/**
 * Before D451 a job whose runner left a window uncalled below `max_tokens_per_job` ended as `failed(token-limit:<n>)`
 * too, and `extraction backfill --cut` held it while the limit of its kind stayed no higher than `<n>` (privat: two small
 * mails at 1 000 000, 2026-11-18). A job whose last pass booked less than `<n>` did not reach the limit, so it takes the
 * code it would end with now, `token-estimate-exhausted:0`: no estimate gives the mark 0, so `--cut` queues it again as
 * a new pass with the whole limit. Its last pass is its usage above `tokens_before_pass` as charged; 0056 charged the
 * rows before it every token in full, as the limit then counted them. A job that booked `<n>` or more keeps its code.
 */
export const migration: Migration = {
  version: 59,
  sql: `
UPDATE extraction_job SET outcome = json_set(outcome, '$.error', 'token-estimate-exhausted:0')
WHERE state = 'failed' AND json_extract(outcome, '$.error') GLOB 'token-limit:[0-9]*'
  AND coalesce((SELECT sum(charged_tokens) FROM extraction_usage WHERE job_id = extraction_job.id), 0) - tokens_before_pass
    < CAST(substr(json_extract(outcome, '$.error'), length('token-limit:') + 1) AS INTEGER);
`,
};
