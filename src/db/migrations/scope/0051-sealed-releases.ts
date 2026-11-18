import type { Migration } from "../../migrate.js";
import { HOLDER_ID, INSTANT, SCOPE, SHA256, SSH_FINGERPRINT, SSH_SIGNATURE, TYPED } from "./0040-sealed.js";

/**
 * Release on the host (architecture.md §16.4, §16.14 4g, §16.17 4g-1, D442): the request (`sealed_release`), the holder's
 * signed answer or the host's expiry (`sealed_release_outcome`), the holder's signed report or the one fetch of a
 * `caller` value (`sealed_release_delivery`), and the signer events of a version (`sealed_event`), whose only reader is
 * `src/sealed/events.ts` and which has no writer in PR 4 (R8). Every row is complete at its insert (S5), so every table is
 * append-only; one outcome and one report per release by their primary key. The CHECKs tie a stored statement to its row
 * (`json_valid` guards `json_extract` inside a CASE, as 0046 does); the triggers hold also while `foreign_keys` is off.
 * A signed row keeps the statement beside its signature, as `sealed_blob_check` does, so the signed bytes stay checkable.
 */
export const OBJECT_OF = (condition: string): string => `CASE WHEN json_valid(statement) THEN json_type(statement) = 'object' AND ${condition} ELSE 0 END`;
export const ID = (column: string, prefix: string): string => `${column} GLOB '${prefix}-${"[a-z0-9]".repeat(12)}'`;
/** `GrantId` of §16.5: `person:` or `service:` and a sequence number without a leading zero. */
const GRANT = (column: string): string =>
  `(${column} GLOB 'person:[1-9]*' AND length(${column}) <= 16 AND substr(${column}, 8) NOT GLOB '*[^0-9]*')
    OR (${column} GLOB 'service:[1-9]*' AND length(${column}) <= 17 AND substr(${column}, 9) NOT GLOB '*[^0-9]*')`;
/** `Sink` of §16.5: the three fixed sinks or `endpoint:` and a name `^[a-z][a-z0-9-]{1,39}$`. */
const SINK = (column: string): string =>
  `${column} IN ('display','caller','restore') OR (${column} GLOB 'endpoint:[a-z]*' AND length(${column}) BETWEEN 11 AND 49 AND substr(${column}, 10) NOT GLOB '*[^a-z0-9-]*')`;
/** `ReleaseReason` of §16.10: a closed list, so a denial never carries a value. */
const REASON = "('cap','stopped','pre-check','user-denied','envelope-mismatch','label-mismatch','blob-mismatch','unconfirmed','replay','operation')";
const SID_OF = (entryId: string): string => `substr(${entryId}, length(${SCOPE}) + 2)`;

export const migration: Migration = {
  version: 51,
  sql: `
CREATE TABLE sealed_release (
  id TEXT PRIMARY KEY NOT NULL CHECK (${ID("id", "rel")}),
  op TEXT NOT NULL CHECK (${ID("op", "op")}),
  ref TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  n INTEGER NOT NULL CHECK (n >= 1),
  sink TEXT NOT NULL CHECK (${SINK("sink")}),
  requester_grant TEXT NOT NULL CHECK (${GRANT("requester_grant")}),
  requested_at TEXT NOT NULL CHECK (${INSTANT("requested_at")}),
  expires_at TEXT NOT NULL CHECK (${INSTANT("expires_at")}),
  blob_sha256 TEXT NOT NULL CHECK (${SHA256("blob_sha256")}),
  epoch INTEGER NOT NULL CHECK (epoch >= 1),
  CHECK (julianday(expires_at) > julianday(requested_at)),
  ${TYPED(["id", "op", "ref", "entry_id", "sink", "requester_grant", "requested_at", "expires_at", "blob_sha256"], ["n", "epoch"])},
  FOREIGN KEY (op) REFERENCES sealed_operation(op),
  FOREIGN KEY (entry_id, n) REFERENCES sealed_version(entry_id, n)) WITHOUT ROWID;
CREATE INDEX sealed_release_op ON sealed_release(op);
CREATE INDEX sealed_release_requester ON sealed_release(requester_grant, requested_at);
CREATE INDEX sealed_release_requested ON sealed_release(requested_at);
CREATE TRIGGER sealed_release_known BEFORE INSERT ON sealed_release
WHEN NOT EXISTS (SELECT 1 FROM sealed_operation WHERE op = NEW.op)
BEGIN SELECT RAISE(ABORT, 'sealed-operation-unknown'); END;
-- the ref as asked names the entry, with no version or with exactly the one stored (R9)
CREATE TRIGGER sealed_release_ref BEFORE INSERT ON sealed_release
WHEN NEW.ref IS NOT 'groundnote:sealed/' || ${SCOPE} || '/' || ${SID_OF("NEW.entry_id")}
 AND NEW.ref IS NOT 'groundnote:sealed/' || ${SCOPE} || '/' || ${SID_OF("NEW.entry_id")} || '@' || NEW.n
BEGIN SELECT RAISE(ABORT, 'sealed-not-in-scope'); END;
-- the served blob is a blob of that version, in the epoch stored beside it
CREATE TRIGGER sealed_release_blob BEFORE INSERT ON sealed_release
WHEN NOT EXISTS (SELECT 1 FROM sealed_blob WHERE entry_id = NEW.entry_id AND n = NEW.n AND blob_sha256 = NEW.blob_sha256 AND epoch = NEW.epoch)
BEGIN SELECT RAISE(ABORT, 'sealed-blob-mismatch'); END;

CREATE TABLE sealed_release_outcome (
  release_id TEXT PRIMARY KEY NOT NULL,   -- one outcome per release
  outcome TEXT NOT NULL CHECK (outcome IN ('released','denied','expired')),
  reason_code TEXT CHECK (reason_code IS NULL OR reason_code IN ${REASON}),
  holder_id TEXT CHECK (holder_id IS NULL OR ${HOLDER_ID("holder_id")}),
  statement TEXT,
  holder_sig TEXT CHECK (holder_sig IS NULL OR ${SSH_SIGNATURE("holder_sig")}),
  decided_at TEXT NOT NULL CHECK (${INSTANT("decided_at")}),
  -- expired is the host's and never signed; released and denied are the holder's signed answer
  CHECK ((outcome = 'expired') = (holder_id IS NULL) AND (holder_id IS NULL) = (statement IS NULL) AND (statement IS NULL) = (holder_sig IS NULL)),
  CHECK ((outcome = 'denied') = (reason_code IS NOT NULL)),
  CHECK (statement IS NULL OR ${OBJECT_OF(`json_extract(statement, '$.release_id') IS release_id AND json_extract(statement, '$.outcome') IS outcome
    AND json_extract(statement, '$.reason') IS reason_code AND json_extract(statement, '$.holder') IS holder_id AND json_extract(statement, '$.decided_at') IS decided_at`)}),
  ${TYPED(["release_id", "outcome", "decided_at"], [], ["reason_code", "holder_id", "statement", "holder_sig"])},
  FOREIGN KEY (release_id) REFERENCES sealed_release(id)) WITHOUT ROWID;
CREATE TRIGGER sealed_release_outcome_known BEFORE INSERT ON sealed_release_outcome
WHEN NOT EXISTS (SELECT 1 FROM sealed_release WHERE id = NEW.release_id)
BEGIN SELECT RAISE(ABORT, 'sealed-release-unknown'); END;
-- the signed answer names the request's operation, version, blob and sink
CREATE TRIGGER sealed_release_outcome_bound BEFORE INSERT ON sealed_release_outcome
WHEN NEW.statement IS NOT NULL AND EXISTS (SELECT 1 FROM sealed_release WHERE id = NEW.release_id)
  AND NOT EXISTS (SELECT 1 FROM sealed_release r WHERE r.id = NEW.release_id
  AND r.op IS json_extract(NEW.statement, '$.op') AND r.sink IS json_extract(NEW.statement, '$.sink')
  AND r.blob_sha256 IS json_extract(NEW.statement, '$.blob_sha256')
  AND json_extract(NEW.statement, '$.ref') IS 'groundnote:sealed/' || ${SCOPE} || '/' || ${SID_OF("r.entry_id")} || '@' || r.n)
BEGIN SELECT RAISE(ABORT, 'sealed-outcome-mismatch'); END;

CREATE TABLE sealed_release_delivery (
  release_id TEXT PRIMARY KEY NOT NULL,   -- one report per release
  holder_id TEXT CHECK (holder_id IS NULL OR ${HOLDER_ID("holder_id")}),
  statement TEXT,
  signature TEXT CHECK (signature IS NULL OR ${SSH_SIGNATURE("signature")}),
  delivered_at TEXT NOT NULL CHECK (${INSTANT("delivered_at")}),
  -- unsigned only for the one fetch of a caller value (4g-4)
  CHECK ((holder_id IS NULL) = (statement IS NULL) AND (statement IS NULL) = (signature IS NULL)),
  CHECK (statement IS NULL OR ${OBJECT_OF(`json_extract(statement, '$.release_id') IS release_id AND json_extract(statement, '$.holder') IS holder_id
    AND json_extract(statement, '$.delivered_at') IS delivered_at`)}),
  ${TYPED(["release_id", "delivered_at"], [], ["holder_id", "statement", "signature"])},
  FOREIGN KEY (release_id) REFERENCES sealed_release(id)) WITHOUT ROWID;
-- only after released, by the same holder; a signed report only for an endpoint, an unsigned row only for caller
CREATE TRIGGER sealed_release_delivery_released BEFORE INSERT ON sealed_release_delivery
WHEN NOT EXISTS (SELECT 1 FROM sealed_release_outcome WHERE release_id = NEW.release_id AND outcome = 'released'
  AND (NEW.holder_id IS NULL OR holder_id = NEW.holder_id))
BEGIN SELECT RAISE(ABORT, 'sealed-release-not-released'); END;
CREATE TRIGGER sealed_release_delivery_sink BEFORE INSERT ON sealed_release_delivery
WHEN NOT EXISTS (SELECT 1 FROM sealed_release r WHERE r.id = NEW.release_id
  AND CASE WHEN NEW.holder_id IS NULL THEN r.sink = 'caller'
           ELSE r.sink GLOB 'endpoint:*' AND r.op IS json_extract(NEW.statement, '$.op') AND r.sink IS json_extract(NEW.statement, '$.sink') END)
BEGIN SELECT RAISE(ABORT, 'sealed-release-sink'); END;

CREATE TABLE sealed_event (
  seq INTEGER PRIMARY KEY,                 -- insert order: the key of a row and the tie-break of two equal at
  entry_id TEXT NOT NULL,
  n INTEGER CHECK (n IS NULL OR n >= 1),
  blob_sha256 TEXT CHECK (blob_sha256 IS NULL OR ${SHA256("blob_sha256")}),
  kind TEXT NOT NULL CHECK (kind IN ('confirm','manual-seal','lock','unlock','dismiss')),
  -- at most milliseconds: julianday, which orders the events, is exact to the millisecond and no finer
  at TEXT NOT NULL CHECK (${INSTANT("at")} AND (at GLOB '????-??-??T??:??:??Z' OR at GLOB '????-??-??T??:??:??.[0-9][0-9][0-9]Z')),
  by TEXT NOT NULL CHECK (by = 'policy' OR ${SSH_FINGERPRINT("by")}),
  statement TEXT NOT NULL,
  signature TEXT CHECK (signature IS NULL OR ${SSH_SIGNATURE("signature")}),
  reason_code TEXT CHECK (reason_code IS NULL OR (length(reason_code) BETWEEN 2 AND 40 AND reason_code GLOB '[a-z]*' AND reason_code NOT GLOB '*[^a-z0-9-]*')),
  -- a version for confirm and manual-seal, the whole entry for lock, unlock and dismiss
  CHECK ((n IS NULL) = (kind IN ('lock','unlock','dismiss')) AND (n IS NULL) = (blob_sha256 IS NULL)),
  -- policy only confirms, and only a policy confirm goes unsigned (Q12)
  CHECK (by <> 'policy' OR kind = 'confirm'),
  CHECK ((signature IS NULL) = (by = 'policy')),
  CHECK (${OBJECT_OF(`json_extract(statement, '$.at') IS at AND (kind <> 'confirm'
    OR (json_extract(statement, '$.n') IS n AND json_extract(statement, '$.blob_sha256') IS blob_sha256))`)}),
  CHECK (typeof(entry_id) = 'text' AND typeof(kind) = 'text' AND typeof(at) = 'text' AND typeof(by) = 'text' AND typeof(statement) = 'text'
    AND typeof(n) IN ('integer','null') AND typeof(blob_sha256) IN ('text','null') AND typeof(signature) IN ('text','null')
    AND typeof(reason_code) IN ('text','null')),
  FOREIGN KEY (entry_id) REFERENCES sealed_entry(id));
CREATE INDEX sealed_event_version ON sealed_event(entry_id, n, kind);
CREATE TRIGGER sealed_event_in_scope BEFORE INSERT ON sealed_event
WHEN json_extract(NEW.statement, '$.scope') IS NOT ${SCOPE}
  OR NOT EXISTS (SELECT 1 FROM sealed_entry WHERE id = NEW.entry_id)
  OR (NEW.kind = 'confirm' AND NEW.entry_id IS NOT ${SCOPE} || '-' || json_extract(NEW.statement, '$.sid'))
BEGIN SELECT RAISE(ABORT, 'sealed-not-in-scope'); END;
CREATE TRIGGER sealed_event_blob BEFORE INSERT ON sealed_event
WHEN NEW.n IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sealed_blob WHERE entry_id = NEW.entry_id AND n = NEW.n AND blob_sha256 = NEW.blob_sha256)
BEGIN SELECT RAISE(ABORT, 'sealed-blob-mismatch'); END;

CREATE TRIGGER sealed_release_no_update BEFORE UPDATE ON sealed_release BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_release_no_delete BEFORE DELETE ON sealed_release BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_release_outcome_no_update BEFORE UPDATE ON sealed_release_outcome BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_release_outcome_no_delete BEFORE DELETE ON sealed_release_outcome BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_release_delivery_no_update BEFORE UPDATE ON sealed_release_delivery BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_release_delivery_no_delete BEFORE DELETE ON sealed_release_delivery BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_event_no_update BEFORE UPDATE ON sealed_event BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_event_no_delete BEFORE DELETE ON sealed_event BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
