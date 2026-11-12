import type { Migration } from "../../migrate.js";

/**
 * The tokens a job had booked when an operator queued it again in place (D438): `extraction backfill --cut` for a job
 * ended at the token limit, and the rerun of a `secret-detected` rejection (D411). Grant and emergency brake count only
 * the tokens of the current pass, the booked usage above this mark; the monthly budget still counts every row of
 * `extraction_usage`, which stays append-only. 0 for a job never queued again.
 */
export const migration: Migration = {
  version: 47,
  sql: `
ALTER TABLE extraction_job ADD COLUMN tokens_before_pass INTEGER NOT NULL DEFAULT 0 CHECK (tokens_before_pass >= 0);
`,
};
