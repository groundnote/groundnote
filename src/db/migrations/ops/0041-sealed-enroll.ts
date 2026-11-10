import type { Migration } from "../../migrate.js";

const HOLDER_ID = "length(holder_id) = 10 AND substr(holder_id, 1, 2) = 'h-' AND substr(holder_id, 3) NOT GLOB '*[^a-z0-9]*'";
const INSTANT = (column: string): string => `${column} GLOB '????-??-??T??:??:??*Z' AND julianday(${column}) IS NOT NULL`;

/**
 * Enrollment of key holders (architecture.md §16.4, §16.9, D425). A recovery holder is offline and never registered on
 * the host: 0040 admits the kind, so this trigger refuses it (0040 is shipped and stays). `sealed_enroll_challenge` keeps
 * the proof of possession across a restart of the service: the challenge as signed, the SHA-256 of the nonce encrypted
 * to the recipient (never the nonce), its time window, and `consumed_at`, set once at the first `finish`.
 */
export const migration: Migration = {
  version: 41,
  sql: `
CREATE TRIGGER key_holder_no_recovery BEFORE INSERT ON key_holder WHEN NEW.kind = 'recovery'
BEGIN SELECT RAISE(ABORT, 'key-holder-recovery'); END;
CREATE TABLE sealed_enroll_challenge (
  id TEXT PRIMARY KEY CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'),
  holder_id TEXT NOT NULL CHECK (${HOLDER_ID}),
  kind TEXT NOT NULL CHECK (kind IN ('always-on','interactive')),
  recipient TEXT NOT NULL CHECK (recipient GLOB 'age1?*' AND recipient NOT GLOB '*[^a-z0-9]*'),
  auth_key TEXT NOT NULL CHECK (auth_key GLOB 'ssh-ed25519 ?*' OR auth_key GLOB 'ecdsa-sha2-nistp256 ?*'),
  statement TEXT NOT NULL CHECK (length(statement) > 0),
  nonce_sha256 TEXT NOT NULL CHECK (length(nonce_sha256) = 64 AND nonce_sha256 NOT GLOB '*[^0-9a-f]*'),
  issued_at TEXT NOT NULL CHECK (${INSTANT("issued_at")}),
  expires_at TEXT NOT NULL CHECK (${INSTANT("expires_at")} AND julianday(expires_at) > julianday(issued_at)),
  consumed_at TEXT CHECK (consumed_at IS NULL OR (${INSTANT("consumed_at")})),
  CHECK (typeof(id) = 'text' AND typeof(holder_id) = 'text' AND typeof(kind) = 'text' AND typeof(recipient) = 'text'
    AND typeof(auth_key) = 'text' AND typeof(statement) = 'text' AND typeof(nonce_sha256) = 'text'
    AND typeof(issued_at) = 'text' AND typeof(expires_at) = 'text' AND typeof(consumed_at) IN ('text','null')));
CREATE TRIGGER sealed_enroll_challenge_consume_only BEFORE UPDATE ON sealed_enroll_challenge WHEN NOT (OLD.consumed_at IS NULL
  AND NEW.consumed_at IS NOT NULL AND NEW.id IS OLD.id AND NEW.holder_id IS OLD.holder_id AND NEW.kind IS OLD.kind
  AND NEW.recipient IS OLD.recipient AND NEW.auth_key IS OLD.auth_key AND NEW.statement IS OLD.statement
  AND NEW.nonce_sha256 IS OLD.nonce_sha256 AND NEW.issued_at IS OLD.issued_at AND NEW.expires_at IS OLD.expires_at)
BEGIN SELECT RAISE(ABORT, 'sealed-enroll-consume-only'); END;
`,
};
