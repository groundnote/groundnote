import type { Migration } from "../../migrate.js";

/**
 * `extraction_usage` keeps the cache split a runner reports, so the cache hit rate can be read from the file and
 * not only from the log. Both are parts of `input_tokens`, as in the contract `Usage`. NULL means the runner
 * reported no split: every row booked before this migration, and a runner that leaves the fields out.
 */
export const migration: Migration = {
  version: 36,
  sql: `
ALTER TABLE extraction_usage ADD COLUMN cache_read_input_tokens INTEGER
  CHECK (cache_read_input_tokens IS NULL OR (cache_read_input_tokens >= 0 AND cache_read_input_tokens <= input_tokens));
ALTER TABLE extraction_usage ADD COLUMN cache_creation_input_tokens INTEGER
  CHECK (cache_creation_input_tokens IS NULL OR (cache_creation_input_tokens >= 0 AND coalesce(cache_read_input_tokens, 0) + cache_creation_input_tokens <= input_tokens));
`,
};
