import type { Migration } from "../../migrate.js";

/**
 * The tokens the last claim of a job granted it (D451, review R2): its need with one retry, or less when the rest of
 * `max_tokens_per_job` after earlier claims of the pass could not carry that need. A window left uncalled is then the
 * limit's doing, not the estimate's, and the delivery has to tell the two apart. NULL before a claim and for a job
 * claimed before this migration.
 */
export const migration: Migration = {
  version: 58,
  sql: `
ALTER TABLE extraction_job ADD COLUMN granted_tokens INTEGER CHECK (granted_tokens IS NULL OR granted_tokens >= 1);
`,
};
