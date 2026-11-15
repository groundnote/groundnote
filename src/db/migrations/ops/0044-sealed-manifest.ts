import type { Migration } from "../../migrate.js";

/**
 * The integrity manifest of the host (docs/architecture.md §16.16, 4f-1c, D441): instance-wide, so an ops table that no
 * scope export carries. `src/sealed/manifest-store.ts` is the only writer; it inserts a manifest and one signature per
 * named scope in one transaction, so every row is complete at its insert (16.1 S5). Both tables are append-only. A
 * manifest takes exactly the `seq` one above the newest stored one (1 for the first), so a far `seq` cannot close the
 * range, and a signature only the newest manifest's, so no signature joins an older manifest later.
 */
export const migration: Migration = {
  version: 44,
  sql: `
CREATE TABLE sealed_manifest (
  seq INTEGER PRIMARY KEY CHECK (seq BETWEEN 1 AND 2147483647),
  statement TEXT NOT NULL CHECK (typeof(statement) = 'text' AND length(statement) >= 1),   -- the signed bytes, canonical JSON
  statement_sha256 TEXT NOT NULL CHECK (length(statement_sha256) = 64 AND statement_sha256 NOT GLOB '*[^0-9a-f]*'),
  submitted_at TEXT NOT NULL CHECK (submitted_at GLOB '????-??-??T??:??:??*Z')
);
CREATE TABLE sealed_manifest_signature (
  seq INTEGER NOT NULL REFERENCES sealed_manifest(seq),
  scope TEXT NOT NULL CHECK (typeof(scope) = 'text' AND length(scope) >= 1),
  signature TEXT NOT NULL CHECK (typeof(signature) = 'text' AND length(signature) >= 1),
  PRIMARY KEY (seq, scope)
);
CREATE TRIGGER sealed_manifest_seq_rises BEFORE INSERT ON sealed_manifest
WHEN NEW.seq IS NOT (SELECT coalesce(max(seq), 0) + 1 FROM sealed_manifest)
BEGIN SELECT RAISE(ABORT, 'sealed-manifest-seq'); END;
CREATE TRIGGER sealed_manifest_signature_newest BEFORE INSERT ON sealed_manifest_signature
WHEN NEW.seq IS NOT (SELECT max(seq) FROM sealed_manifest)
BEGIN SELECT RAISE(ABORT, 'sealed-manifest-signature-newest'); END;
CREATE TRIGGER sealed_manifest_no_update BEFORE UPDATE ON sealed_manifest BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_manifest_no_delete BEFORE DELETE ON sealed_manifest BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_manifest_signature_no_update BEFORE UPDATE ON sealed_manifest_signature BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_manifest_signature_no_delete BEFORE DELETE ON sealed_manifest_signature BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
