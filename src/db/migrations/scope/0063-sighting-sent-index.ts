import type { Migration } from "../../migrate.js";

/**
 * The automatic trust follow-up reads the proven `sent` sightings first seen after its mark in every pass of every scope
 * (architecture.md §17.5, V7c-2; security review S3): without an index it scanned the whole table each time.
 */
export const migration: Migration = {
  version: 63,
  sql: `
CREATE INDEX source_sighting_sent_seen ON source_sighting (first_seen_at) WHERE folder = 'sent' AND proof IS NOT NULL;
`,
};
