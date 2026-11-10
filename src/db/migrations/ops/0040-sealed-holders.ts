import type { Migration } from "../../migrate.js";

/**
 * The key holders of sealed entries (architecture.md §16.4, §16.9, D419): instance-wide, one row per holder the host
 * registered, inert until a signed epoch names it (§16.5). The host keeps public data only (S1): the age `recipient` and
 * the `auth_key` that authenticates the channel, an OpenSSH public key line without comment. A holder is never deleted;
 * `revoked_at` is set once, never ahead of the clock, and nothing else changes, like `grant_disable_only`.
 */
export const migration: Migration = {
  version: 40,
  sql: `
CREATE TABLE key_holder (
  id TEXT PRIMARY KEY CHECK (length(id) = 10 AND substr(id, 1, 2) = 'h-' AND substr(id, 3) NOT GLOB '*[^a-z0-9]*'),
  kind TEXT NOT NULL CHECK (kind IN ('always-on','interactive','recovery')),
  recipient TEXT NOT NULL CHECK (recipient GLOB 'age1?*' AND recipient NOT GLOB '*[^a-z0-9]*'),
  auth_key TEXT NOT NULL CHECK (
    (auth_key GLOB 'ssh-ed25519 [A-Za-z0-9+/]*' AND substr(auth_key, 13) NOT GLOB '*[^A-Za-z0-9+/=]*' AND substr(auth_key, 13) NOT GLOB '*=*[^=]*' AND auth_key NOT GLOB '*===*')
    OR (auth_key GLOB 'ecdsa-sha2-nistp256 [A-Za-z0-9+/]*' AND substr(auth_key, 21) NOT GLOB '*[^A-Za-z0-9+/=]*' AND substr(auth_key, 21) NOT GLOB '*=*[^=]*' AND auth_key NOT GLOB '*===*')),
  enrolled_at TEXT NOT NULL CHECK (enrolled_at GLOB '????-??-??T??:??:??*Z' AND julianday(enrolled_at) IS NOT NULL),
  revoked_at TEXT CHECK (revoked_at IS NULL OR (revoked_at GLOB '????-??-??T??:??:??*Z' AND julianday(revoked_at) IS NOT NULL
    AND julianday(revoked_at) >= julianday(enrolled_at))),
  -- §16.5: the interactive holder decrypts with a Secure Enclave tag key, the recovery holder with an X25519 identity.
  CHECK (kind <> 'interactive' OR recipient GLOB 'age1tag1?*'),
  CHECK (kind <> 'recovery' OR recipient NOT GLOB 'age1tag1*'),
  CHECK (typeof(id) = 'text' AND typeof(kind) = 'text' AND typeof(recipient) = 'text' AND typeof(auth_key) = 'text'
    AND typeof(enrolled_at) = 'text' AND typeof(revoked_at) IN ('text','null')));
CREATE TRIGGER key_holder_revoke_only BEFORE UPDATE ON key_holder WHEN NOT (OLD.revoked_at IS NULL
  AND NEW.revoked_at IS NOT NULL AND NEW.id IS OLD.id AND NEW.kind IS OLD.kind AND NEW.recipient IS OLD.recipient
  AND NEW.auth_key IS OLD.auth_key AND NEW.enrolled_at IS OLD.enrolled_at)
BEGIN SELECT RAISE(ABORT, 'key-holder-revoke-only'); END;
-- A revocation dated ahead would let a holder count as active until then; five minutes cover clock skew.
CREATE TRIGGER key_holder_revoked_not_ahead_insert BEFORE INSERT ON key_holder
WHEN NEW.revoked_at IS NOT NULL AND (julianday(NEW.revoked_at) IS NULL OR julianday(NEW.revoked_at) > julianday('now', '+5 minutes'))
BEGIN SELECT RAISE(ABORT, 'key-holder-revoked-ahead'); END;
CREATE TRIGGER key_holder_revoked_not_ahead_update BEFORE UPDATE OF revoked_at ON key_holder
WHEN NEW.revoked_at IS NOT NULL AND (julianday(NEW.revoked_at) IS NULL OR julianday(NEW.revoked_at) > julianday('now', '+5 minutes'))
BEGIN SELECT RAISE(ABORT, 'key-holder-revoked-ahead'); END;
CREATE TRIGGER key_holder_no_delete BEFORE DELETE ON key_holder BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
