import type { Migration } from "../../migrate.js";

/**
 * Operations on the host (architecture.md §16.4, §16.14 4b, D434): the draft as the host built it, at most one signature
 * and at most one `revoke-op` per operation. Every row is complete at its insert (S5), so all three tables are
 * append-only. The CHECKs tie a stored statement to its row: `json_extract` raises on text that is no JSON, so
 * `json_valid` guards it inside a CASE, whose branches SQLite evaluates only when taken. The triggers on `op` hold also
 * while `foreign_keys` is off, as the trigger of 0044 does for a blob's epoch.
 */
const OP = (column: string): string => `${column} GLOB 'op-[a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9]'`;
const OBJECT_OF = (condition: string): string => `CASE WHEN json_valid(statement) THEN json_type(statement) = 'object' AND ${condition} ELSE 0 END`;

export const migration: Migration = {
  version: 45,
  sql: `
CREATE TABLE sealed_operation (
  op TEXT PRIMARY KEY NOT NULL CHECK (${OP("op")}),
  statement TEXT NOT NULL CHECK (${OBJECT_OF("json_extract(statement, '$.op') IS op")}),
  drafted_by TEXT NOT NULL CHECK (typeof(drafted_by) = 'text' AND length(drafted_by) BETWEEN 1 AND 40),
  drafted_at TEXT NOT NULL CHECK (typeof(drafted_at) = 'text')) WITHOUT ROWID;

CREATE TABLE sealed_operation_signature (
  op TEXT PRIMARY KEY NOT NULL REFERENCES sealed_operation(op),
  signature TEXT NOT NULL CHECK (typeof(signature) = 'text' AND length(signature) > 0),
  signer_fingerprint TEXT NOT NULL CHECK (signer_fingerprint GLOB 'SHA256:*' AND length(signer_fingerprint) = 50),
  signed_at TEXT NOT NULL CHECK (typeof(signed_at) = 'text')) WITHOUT ROWID;

CREATE TABLE sealed_operation_revoke (
  op TEXT PRIMARY KEY NOT NULL REFERENCES sealed_operation(op),
  statement TEXT NOT NULL CHECK (${OBJECT_OF("json_extract(statement, '$.action') IS 'revoke-op' AND json_extract(statement, '$.target') IS op")}),
  signature TEXT NOT NULL CHECK (typeof(signature) = 'text' AND length(signature) > 0),
  signer_fingerprint TEXT NOT NULL CHECK (signer_fingerprint GLOB 'SHA256:*' AND length(signer_fingerprint) = 50),
  received_at TEXT NOT NULL CHECK (typeof(received_at) = 'text')) WITHOUT ROWID;

CREATE TRIGGER sealed_operation_signature_known BEFORE INSERT ON sealed_operation_signature
WHEN NOT EXISTS (SELECT 1 FROM sealed_operation WHERE op = NEW.op)
BEGIN SELECT RAISE(ABORT, 'sealed-operation-unknown'); END;
CREATE TRIGGER sealed_operation_revoke_known BEFORE INSERT ON sealed_operation_revoke
WHEN NOT EXISTS (SELECT 1 FROM sealed_operation WHERE op = NEW.op)
BEGIN SELECT RAISE(ABORT, 'sealed-operation-unknown'); END;

CREATE TRIGGER sealed_operation_no_update BEFORE UPDATE ON sealed_operation BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_operation_no_delete BEFORE DELETE ON sealed_operation BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_operation_signature_no_update BEFORE UPDATE ON sealed_operation_signature BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_operation_signature_no_delete BEFORE DELETE ON sealed_operation_signature BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_operation_revoke_no_update BEFORE UPDATE ON sealed_operation_revoke BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_operation_revoke_no_delete BEFORE DELETE ON sealed_operation_revoke BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
