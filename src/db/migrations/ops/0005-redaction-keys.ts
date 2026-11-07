import type { Migration } from "../../migrate.js";

/**
 * The redaction journal, its purge state, the search-log ids still to clear in other scopes and the key registry
 * (docs/redaction.md §7, 4.4). The journal holds refs, ids and enums only; `scope_key` holds public recipients only,
 * never identities.
 */
export const migration: Migration = {
  version: 5,
  sql: `
CREATE TRIGGER grant_redact_person_only BEFORE INSERT ON grant
WHEN NEW.kind <> 'person' AND instr(NEW.rights, '"redact"') > 0
BEGIN SELECT RAISE(ABORT, 'redact-person-only'); END;

CREATE TABLE redaction_log (                       -- append-only by trigger, no content
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, seq INTEGER NOT NULL, target TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('erasure-request','confidential','capture-error','other')),
  decided_by TEXT NOT NULL CHECK (decided_by GLOB 'person:*'), decided_by_identity TEXT NOT NULL,
  redacted_at TEXT NOT NULL CHECK (redacted_at GLOB '????-??-??T??:??:??*Z'),
  rotate_requested INTEGER NOT NULL CHECK (rotate_requested IN (0,1)),
  UNIQUE (scope, seq), UNIQUE (scope, target));
CREATE TRIGGER redaction_log_no_update BEFORE UPDATE ON redaction_log BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER redaction_log_no_delete BEFORE DELETE ON redaction_log BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TABLE redaction_purge (                     -- mutable state
  id TEXT PRIMARY KEY REFERENCES redaction_log(id),
  state TEXT NOT NULL CHECK (state IN ('journaled','purged','pending','litestream')),
  updated_at TEXT NOT NULL CHECK (updated_at GLOB '????-??-??T??:??:??*Z'));

CREATE TABLE redaction_foreign_scrub (             -- search-log ids to clear in another scope: random ids, no content
  scope TEXT NOT NULL,
  log_id TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK (created_at GLOB '????-??-??T??:??:??*Z'),
  PRIMARY KEY (scope, log_id));

CREATE TABLE scope_key (                           -- ids and public recipients, never identities
  scope TEXT NOT NULL,                             -- a scope name, or '@instance' for ops.sqlite copies
  key_id TEXT NOT NULL CHECK (key_id GLOB 'k????????????'),
  recipient TEXT NOT NULL CHECK (recipient GLOB 'age1*' AND length(recipient) = 62 AND substr(recipient, 5) NOT GLOB '*[^02-9ac-hj-np-z]*'),
  created_at TEXT NOT NULL, rotated_at TEXT, discarded_at TEXT,
  PRIMARY KEY (scope, key_id),
  CHECK (discarded_at IS NULL OR rotated_at IS NOT NULL));
CREATE UNIQUE INDEX scope_key_current ON scope_key(scope) WHERE rotated_at IS NULL;
CREATE TRIGGER scope_key_guard BEFORE UPDATE ON scope_key WHEN NOT (
  NEW.scope IS OLD.scope AND NEW.key_id IS OLD.key_id AND NEW.recipient IS OLD.recipient AND NEW.created_at IS OLD.created_at
  AND (OLD.rotated_at IS NULL OR NEW.rotated_at IS OLD.rotated_at)
  AND (OLD.discarded_at IS NULL OR NEW.discarded_at IS OLD.discarded_at))
BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER scope_key_no_delete BEFORE DELETE ON scope_key BEGIN SELECT RAISE(ABORT, 'append-only'); END;

ALTER TABLE backup_state ADD COLUMN last_copy_key_id TEXT;   -- the key the last copy of \`backup run\` was encrypted to
ALTER TABLE backup_state ADD COLUMN last_copy_sha256 TEXT CHECK (last_copy_sha256 IS NULL OR (length(last_copy_sha256) = 64 AND last_copy_sha256 NOT GLOB '*[^0-9a-f]*'));
ALTER TABLE backup_state ADD COLUMN proven_key_id TEXT;      -- the key that decrypted the copy in the last passed verify or probe
ALTER TABLE backup_state ADD COLUMN proven_at TEXT CHECK (proven_at IS NULL OR proven_at GLOB '????-??-??T??:??:??*Z');
`,
};
