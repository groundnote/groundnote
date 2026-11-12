import type { Migration } from "../../migrate.js";

/**
 * The signed days of a version (architecture.md §16.4, §16.14 4e-1b, D434): at most one `SealedDates` per version, as a
 * signer signed it in `sealed create`, written only by `commitSeal` in the version's transaction. Complete at its insert,
 * so append-only. The CHECK ties the statement to its row as 0046 does (`json_valid` guards `json_extract` inside a
 * CASE); the trigger on the version holds also while `foreign_keys` is off. No backfill: the host cannot sign, and a row
 * copied from `sealed_version` would be its word again.
 */
const OBJECT_OF = (condition: string): string => `CASE WHEN json_valid(statement) THEN json_type(statement) = 'object' AND ${condition} ELSE 0 END`;

export const migration: Migration = {
  version: 48,
  sql: `
CREATE TABLE sealed_version_dates (
  entry_id TEXT NOT NULL,
  n INTEGER NOT NULL CHECK (typeof(n) = 'integer' AND n >= 1),
  statement TEXT NOT NULL CHECK (${OBJECT_OF("json_extract(statement, '$.n') IS n AND json_extract(statement, '$.scope') || '-' || json_extract(statement, '$.sid') IS entry_id")}),
  signature TEXT NOT NULL CHECK (typeof(signature) = 'text' AND length(signature) > 0),
  signer_fingerprint TEXT NOT NULL CHECK (signer_fingerprint GLOB 'SHA256:*' AND length(signer_fingerprint) = 50),
  received_at TEXT NOT NULL CHECK (typeof(received_at) = 'text'),
  PRIMARY KEY (entry_id, n),
  FOREIGN KEY (entry_id, n) REFERENCES sealed_version(entry_id, n)) WITHOUT ROWID;

CREATE TRIGGER sealed_version_dates_known BEFORE INSERT ON sealed_version_dates
WHEN NOT EXISTS (SELECT 1 FROM sealed_version WHERE entry_id = NEW.entry_id AND n = NEW.n)
BEGIN SELECT RAISE(ABORT, 'sealed-version-unknown'); END;

CREATE TRIGGER sealed_version_dates_no_update BEFORE UPDATE ON sealed_version_dates BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_version_dates_no_delete BEFORE DELETE ON sealed_version_dates BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
