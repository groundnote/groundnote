import type { Migration } from "../../migrate.js";

/**
 * The normalized forms of a source version, one row per form, so a quote probe need not normalize the
 * whole text again. Derived: a tombstone deletes the rows (`DERIVED_PURGES`), so DELETE stays open and
 * only UPDATE is refused. A plain rowid table: a value runs to megabytes, and WITHOUT ROWID would keep
 * it in the primary key's tree. A file from before this migration fills up on first use (`ensureReadings`).
 * The index serves the limit on open proposals and the follow-up of a new version, which ask per source.
 */
export const migration: Migration = {
  version: 10,
  sql: `
CREATE TABLE source_reading (
  source_id TEXT NOT NULL REFERENCES source(id),
  version INTEGER NOT NULL CHECK (version >= 1),
  form TEXT NOT NULL CHECK (form IN ('plain','joined','lines','lines_joined')),
  value TEXT NOT NULL,
  PRIMARY KEY (source_id, version, form));
CREATE TRIGGER source_reading_no_update BEFORE UPDATE ON source_reading BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE INDEX rule_version_source ON rule_version (source_id);
`,
};
