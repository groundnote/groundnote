import type { Migration } from "../../migrate.js";

/**
 * Agent grants (D433, docs/architecture.md §4.2 and §5.4): kind `agent` with the auth kinds `access-agent` and
 * `agent-bearer`, rights exactly `["read"]` and a required `expires_at`. SQLite cannot change a table CHECK in place,
 * so `grant` is rebuilt; every row is copied unchanged with `expires_at` NULL. The implicit delete of `DROP TABLE`
 * fires no trigger, and it takes the index and all three triggers of `grant` with it, so they are created again:
 * `grant_disable_only` (0001, now also over `expires_at`), `grant_no_delete` (0001) and `grant_redact_person_only` (0005).
 * A bearer identity (`bearer`, `agent-bearer`) must be SHA-256 hex, the only form `bearerIdentity` stores, so a token
 * in plaintext never lands in the table.
 */
export const migration: Migration = {
  version: 48,
  sql: `
CREATE TABLE grant_new (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,                         -- <kind>:<seq>, e.g. person:2, service:3, agent:4
  kind TEXT NOT NULL CHECK (kind IN ('person','service','agent')),
  auth TEXT NOT NULL CHECK (auth IN ('email','access-service','bearer','access-agent','agent-bearer')),
  identity TEXT NOT NULL,                          -- lowercased email | Access common_name (access-service, access-agent) | sha256 hex of a bearer (bearer, agent-bearer)
  scopes TEXT NOT NULL CHECK (json_valid(scopes) AND json_array_length(scopes) >= 1),
  rights TEXT NOT NULL CHECK (json_valid(rights) AND json_array_length(rights) >= 1),
  label TEXT, active INTEGER NOT NULL CHECK (active IN (0,1)),
  created_at TEXT NOT NULL, disabled_at TEXT,
  expires_at TEXT CHECK (expires_at IS NULL OR expires_at GLOB '????-??-??T??:??:??*Z'),   -- UTC instant; agents only
  CHECK ((kind = 'person') = (auth = 'email')),
  CHECK (kind = 'person' OR instr(rights, '"decide"') = 0),   -- rights stored as canonical JSON array
  CHECK ((active = 1) = (disabled_at IS NULL)),
  CHECK ((kind = 'agent') = (auth IN ('access-agent','agent-bearer'))),
  CHECK ((kind = 'agent') = (expires_at IS NOT NULL)),
  CHECK (auth NOT IN ('bearer','agent-bearer') OR (length(identity) = 64 AND identity NOT GLOB '*[^0-9a-f]*')),
  -- julianday() and strftime() are NULL for a value that is no date, and a CHECK lets NULL pass: coalesce to 0.
  -- The strftime round trip admits only the toISOString form, so a normalised date such as 02-30 is refused too.
  CHECK (kind <> 'agent' OR (rights = '["read"]' AND coalesce(
    strftime('%Y-%m-%dT%H:%M:%fZ', created_at) = created_at AND strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) = expires_at
    AND julianday(expires_at) > julianday(created_at), 0))));
INSERT INTO grant_new (seq, id, kind, auth, identity, scopes, rights, label, active, created_at, disabled_at, expires_at)
  SELECT seq, id, kind, auth, identity, scopes, rights, label, active, created_at, disabled_at, NULL FROM grant;
DROP TABLE grant;
ALTER TABLE grant_new RENAME TO grant;
CREATE UNIQUE INDEX grant_active_identity ON grant(auth, identity) WHERE active = 1;
CREATE TRIGGER grant_disable_only BEFORE UPDATE ON grant WHEN NOT (OLD.active = 1 AND NEW.active = 0
  AND NEW.disabled_at IS NOT NULL AND NEW.id IS OLD.id AND NEW.kind IS OLD.kind AND NEW.auth IS OLD.auth
  AND NEW.identity IS OLD.identity AND NEW.scopes IS OLD.scopes AND NEW.rights IS OLD.rights
  AND NEW.label IS OLD.label AND NEW.created_at IS OLD.created_at AND NEW.expires_at IS OLD.expires_at)
BEGIN SELECT RAISE(ABORT, 'grant-disable-only'); END;
CREATE TRIGGER grant_no_delete BEFORE DELETE ON grant BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER grant_redact_person_only BEFORE INSERT ON grant
WHEN NEW.kind <> 'person' AND instr(NEW.rights, '"redact"') > 0
BEGIN SELECT RAISE(ABORT, 'redact-person-only'); END;
`,
};
