import type { Migration } from "../../migrate.js";

/**
 * One holder per key (D425, security review 2c-2, S2): a recipient and an `auth_key` stand in at most one `key_holder`
 * row, revoked rows included, so a key once registered never comes back under another id. `auth_key` is a canonical line
 * (0040), so the text compares. A challenge for a key a holder already has is refused at the insert too.
 */
export const migration: Migration = {
  version: 42,
  sql: `
CREATE UNIQUE INDEX key_holder_recipient_unique ON key_holder (recipient);
CREATE UNIQUE INDEX key_holder_auth_key_unique ON key_holder (auth_key);
CREATE TRIGGER sealed_enroll_challenge_key_taken BEFORE INSERT ON sealed_enroll_challenge
WHEN EXISTS (SELECT 1 FROM key_holder WHERE recipient = NEW.recipient OR auth_key = NEW.auth_key)
BEGIN SELECT RAISE(ABORT, 'sealed-enroll-key-taken'); END;
`,
};
