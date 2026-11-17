import type { Db } from "../../connection.js";
import type { Migration } from "../../migrate.js";
import { replaceOnce } from "./0008-feeders.js";

/** The update of `sealed_version_subject` in `redaction_apply`, as `redactionSql(REDACTION_COLUMNS)` prints it. */
const SUBJECT_UPDATE =
  "UPDATE sealed_version_subject SET subject_label = '[redacted, see tombstone]' WHERE NEW.target = subject_ref AND subject_label IS NOT NULL;";

/**
 * `redaction_apply` with the subject update last, before the seal, where the generator puts the table that comes last in
 * the registry. It patches the stored trigger instead of printing a whole one, so what earlier migrations added stays.
 */
function redactionApply(db: Db): string {
  const stored = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'redaction_apply'").get() as { sql: string } | undefined)?.sql;
  if (stored === undefined) throw new Error("0040: trigger redaction_apply is not in sqlite_master");
  const patched = replaceOnce(stored, "INSERT INTO redaction_seal (redaction_seq)", `${SUBJECT_UPDATE} INSERT INTO redaction_seal (redaction_seq)`, "seal of redaction_apply");
  return `DROP TRIGGER redaction_apply;\n${patched};`;
}

/** The shape alone lets `…00xZ` or month 13 through; `julianday` and `date` read the value, so it must be a real time or day. */
export const INSTANT = (column: string): string => `${column} GLOB '????-??-??T??:??:??*Z' AND julianday(${column}) IS NOT NULL`;
const DAY = (column: string): string => `${column} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(${column}) IS ${column}`;
export const SHA256 = (column: string): string => `length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*'`;
export const SSH_SIGNATURE = (column: string): string => `${column} GLOB '-----BEGIN SSH SIGNATURE-----*-----END SSH SIGNATURE-----*'`;
/** `SshFingerprint` of architecture.md §16.5: `SHA256:` and 43 characters of unpadded base64. */
export const SSH_FINGERPRINT = (column: string): string =>
  `length(${column}) = 50 AND substr(${column}, 1, 7) = 'SHA256:' AND substr(${column}, 8) NOT GLOB '*[^A-Za-z0-9+/]*'`;
/** `HolderId` of §16.5: `h-` and eight characters `[a-z0-9]`. */
export const HOLDER_ID = (column: string): string => `length(${column}) = 10 AND substr(${column}, 1, 2) = 'h-' AND substr(${column}, 3) NOT GLOB '*[^a-z0-9]*'`;
/** `SealedKind` of §16.3: `^[a-z][a-z0-9-]{1,39}$`. */
const SEALED_KIND = (column: string): string =>
  `length(${column}) BETWEEN 2 AND 40 AND ${column} GLOB '[a-z]*' AND ${column} NOT GLOB '*[^a-z0-9-]*'`;
/** The first 22 bytes of every binary age file: `age-encryption.org/v1` and a line feed. */
const AGE_HEADER = "X'6167652d656e6372797074696f6e2e6f72672f76310a'";
export const SCOPE = "(SELECT scope FROM meta)";
/** `<system>:<key>` of an external subject (§16.4): system `^[a-z][a-z0-9-]{1,39}$`, the first colon, key `^[A-Za-z0-9._:-]{1,128}$`. */
const SYSTEM_KEY = (e: string): string => `instr(${e}, ':') BETWEEN 3 AND 41
    AND substr(${e}, 1, instr(${e}, ':') - 1) GLOB '[a-z]*'
    AND substr(${e}, 1, instr(${e}, ':') - 1) NOT GLOB '*[^a-z0-9-]*'
    AND length(${e}) - instr(${e}, ':') BETWEEN 1 AND 128
    AND substr(${e}, instr(${e}, ':') + 1) NOT GLOB '*[^A-Za-z0-9._:-]*'`;
/** No STRICT tables in this repo: a CHECK binds the storage class, so only `sealed_blob.blob` holds a BLOB. */
export const TYPED = (text: readonly string[], integer: readonly string[], nullableText: readonly string[] = []): string =>
  `CHECK (${[
    ...text.map((c) => `typeof(${c}) = 'text'`),
    ...integer.map((c) => `typeof(${c}) = 'integer'`),
    ...nullableText.map((c) => `typeof(${c}) IN ('text','null')`),
  ].join(" AND ")})`;

/**
 * The schema of sealed entries (architecture.md §16.4, D419): the six scope-file tables the schema PR fixes ahead of PR 2.
 * Nothing writes them yet; `src/sealed/store.ts` arrives with PR 3. Every table is append-only and every row is complete at
 * its insert (S5). No column holds a value or a hash over a value (S2): `blob` is the only ciphertext and the only BLOB
 * column, `blob_sha256` hashes the age file. No trigger here writes into an FTS, lexical or passage index.
 *
 * `sealed_version_subject` joins the redaction registry: an entity tombstone marks `subject_label`, the one copy of a name,
 * so its `_no_update` is the generated `_redaction_only` guard. The other tables keep plain `_no_update` until PR 8.
 * A row `seq` > 1 only resolves an `unresolved` subject or renames the same entity with a new label.
 */
export const migration: Migration = {
  version: 40,
  build: redactionApply,
  sql: `
CREATE TABLE sealed_recipient_set (
  tier TEXT NOT NULL CHECK (tier IN ('standard','strict')),
  epoch INTEGER NOT NULL CHECK (epoch >= 1),
  statement TEXT NOT NULL CHECK (json_valid(statement) AND json_type(statement) = 'object'),
  signature TEXT NOT NULL CHECK (${SSH_SIGNATURE("signature")}),
  signer_fingerprint TEXT NOT NULL CHECK (${SSH_FINGERPRINT("signer_fingerprint")}),
  received_at TEXT NOT NULL CHECK (${INSTANT("received_at")}),
  CHECK (json_extract(statement, '$.tier') IS tier AND json_extract(statement, '$.epoch') IS epoch),
  ${TYPED(["tier", "statement", "signature", "signer_fingerprint", "received_at"], ["epoch"])},
  PRIMARY KEY (tier, epoch)) WITHOUT ROWID;
CREATE TRIGGER sealed_recipient_set_in_scope BEFORE INSERT ON sealed_recipient_set
WHEN json_extract(NEW.statement, '$.scope') IS NOT ${SCOPE}
BEGIN SELECT RAISE(ABORT, 'sealed-not-in-scope'); END;
CREATE TRIGGER sealed_recipient_set_contiguous BEFORE INSERT ON sealed_recipient_set
WHEN NEW.epoch <> 1 + coalesce((SELECT max(epoch) FROM sealed_recipient_set WHERE tier = NEW.tier), 0)
BEGIN SELECT RAISE(ABORT, 'sealed-epoch-gap'); END;

CREATE TABLE sealed_entry (
  id TEXT PRIMARY KEY,                     -- <scope>-s<nnnn>, from seq
  seq INTEGER NOT NULL UNIQUE CHECK (seq >= 1),
  kind TEXT NOT NULL CHECK (${SEALED_KIND("kind")}),
  form TEXT NOT NULL CHECK (form IN ('value','document')),
  -- dms:<adapter>:<doc> has the shape of an external subject, no free text
  origin TEXT NOT NULL CHECK (origin IN ('person','agent','service','client') OR origin GLOB 'intake:?*'
    OR (origin GLOB 'dms:*' AND ${SYSTEM_KEY("substr(origin, 5)")})),
  created_at TEXT NOT NULL CHECK (${INSTANT("created_at")}),
  created_by TEXT NOT NULL CHECK (length(created_by) > 0),
  ${TYPED(["id", "kind", "form", "origin", "created_at", "created_by"], ["seq"])});
CREATE TRIGGER sealed_entry_in_scope BEFORE INSERT ON sealed_entry
WHEN NEW.id IS NOT ${SCOPE} || '-s' || printf('%04d', NEW.seq)
BEGIN SELECT RAISE(ABORT, 'sealed-not-in-scope'); END;
CREATE TRIGGER sealed_entry_contiguous BEFORE INSERT ON sealed_entry
WHEN NEW.seq <> 1 + coalesce((SELECT max(seq) FROM sealed_entry), 0)
BEGIN SELECT RAISE(ABORT, 'sealed-entry-gap'); END;
CREATE TRIGGER sealed_entry_candidate_in_scope BEFORE INSERT ON sealed_entry
WHEN NEW.origin GLOB 'intake:*' AND NOT (
  substr(NEW.origin, 8, length(${SCOPE}) + 2) = ${SCOPE} || '-c'
  AND length(NEW.origin) - 7 - length(${SCOPE}) - 2 >= 4
  AND substr(NEW.origin, 8 + length(${SCOPE}) + 2) NOT GLOB '*[^0-9]*')
BEGIN SELECT RAISE(ABORT, 'sealed-not-in-scope'); END;

CREATE TABLE sealed_version (
  entry_id TEXT NOT NULL REFERENCES sealed_entry(id),
  n INTEGER NOT NULL CHECK (n >= 1),
  valid_until TEXT CHECK (valid_until IS NULL OR ${DAY("valid_until")}),
  document_date TEXT CHECK (document_date IS NULL OR ${DAY("document_date")}),
  media_type TEXT CHECK (media_type IS NULL OR (media_type GLOB '?*/?*' AND media_type NOT GLOB '*[^a-z0-9.+/-]*')),
  size_bucket INTEGER NOT NULL CHECK (size_bucket > 0),
  created_at TEXT NOT NULL CHECK (${INSTANT("created_at")}),
  created_by TEXT NOT NULL CHECK (length(created_by) > 0),
  ${TYPED(["entry_id", "created_at", "created_by"], ["n", "size_bucket"], ["valid_until", "document_date", "media_type"])},
  PRIMARY KEY (entry_id, n)) WITHOUT ROWID;
CREATE TRIGGER sealed_version_contiguous BEFORE INSERT ON sealed_version
WHEN NEW.n <> 1 + coalesce((SELECT max(n) FROM sealed_version WHERE entry_id = NEW.entry_id), 0)
BEGIN SELECT RAISE(ABORT, 'sealed-version-gap'); END;
-- S2: a value is padded to 256-byte buckets and has no media type, a document to 64 KiB and has one.
CREATE TRIGGER sealed_version_form BEFORE INSERT ON sealed_version
WHEN CASE (SELECT form FROM sealed_entry WHERE id = NEW.entry_id)
  WHEN 'value' THEN NEW.media_type IS NOT NULL OR NEW.size_bucket % 256 <> 0
  WHEN 'document' THEN NEW.media_type IS NULL OR NEW.size_bucket % 65536 <> 0
  ELSE 0 END
BEGIN SELECT RAISE(ABORT, 'sealed-version-form'); END;

CREATE TABLE sealed_version_subject (
  entry_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  subject_type TEXT NOT NULL CHECK (subject_type IN ('entity','external','unresolved')),
  subject_ref TEXT,                        -- entity/<id> | <system>:<key> | NULL for unresolved
  subject_label TEXT CHECK (subject_label IS NULL OR length(subject_label) BETWEEN 1 AND 200),
  by TEXT NOT NULL CHECK (length(by) > 0),
  at TEXT NOT NULL CHECK (${INSTANT("at")}),
  CHECK ((subject_type = 'unresolved') = (subject_ref IS NULL)),
  CHECK ((subject_type = 'entity') = (subject_label IS NOT NULL)),
  CHECK (subject_type <> 'entity' OR subject_ref GLOB 'entity/?*'),
  CHECK (subject_type <> 'external' OR (${SYSTEM_KEY("subject_ref")})),
  ${TYPED(["entry_id", "subject_type", "by", "at"], ["n", "seq"], ["subject_ref", "subject_label"])},
  FOREIGN KEY (entry_id, n) REFERENCES sealed_version(entry_id, n),
  PRIMARY KEY (entry_id, n, seq)) WITHOUT ROWID;
CREATE INDEX sealed_version_subject_ref ON sealed_version_subject(subject_ref) WHERE subject_ref IS NOT NULL;
CREATE TRIGGER sealed_version_subject_contiguous BEFORE INSERT ON sealed_version_subject
WHEN NEW.seq <> 1 + coalesce((SELECT max(seq) FROM sealed_version_subject WHERE entry_id = NEW.entry_id AND n = NEW.n), 0)
BEGIN SELECT RAISE(ABORT, 'sealed-subject-gap'); END;
CREATE TRIGGER sealed_version_subject_entity BEFORE INSERT ON sealed_version_subject
WHEN NEW.subject_type = 'entity' AND NOT EXISTS (SELECT 1 FROM entity WHERE 'entity/' || id = NEW.subject_ref)
BEGIN SELECT RAISE(ABORT, 'sealed-subject-unknown'); END;
-- Row seq 1 is the subject sealed into the envelope; a later row resolves an unresolved one or renames the same entity.
CREATE TRIGGER sealed_version_subject_transition BEFORE INSERT ON sealed_version_subject WHEN NEW.seq > 1 BEGIN
  SELECT RAISE(ABORT, 'sealed-subject-transition') FROM sealed_version_subject p
  WHERE p.entry_id = NEW.entry_id AND p.n = NEW.n AND p.seq = NEW.seq - 1
    AND NOT ((p.subject_type = 'unresolved' AND NEW.subject_type <> 'unresolved')
      OR (p.subject_type = 'entity' AND NEW.subject_type = 'entity' AND NEW.subject_ref IS p.subject_ref
        AND NEW.subject_label IS NOT p.subject_label));
END;

CREATE TABLE sealed_blob (
  entry_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  gen INTEGER NOT NULL CHECK (gen >= 1),
  tier TEXT NOT NULL CHECK (tier IN ('standard','strict')),
  epoch INTEGER NOT NULL,
  blob BLOB NOT NULL CHECK (typeof(blob) = 'blob' AND substr(blob, 1, 22) = ${AGE_HEADER}),
  blob_sha256 TEXT NOT NULL CHECK (${SHA256("blob_sha256")}),
  FOREIGN KEY (entry_id, n) REFERENCES sealed_version(entry_id, n),
  ${TYPED(["entry_id", "tier", "blob_sha256"], ["n", "gen", "epoch"])},
  FOREIGN KEY (tier, epoch) REFERENCES sealed_recipient_set(tier, epoch),
  PRIMARY KEY (entry_id, n, gen)) WITHOUT ROWID;
CREATE INDEX sealed_blob_chain ON sealed_blob(tier, epoch);
CREATE TRIGGER sealed_blob_contiguous BEFORE INSERT ON sealed_blob
WHEN NEW.gen <> 1 + coalesce((SELECT max(gen) FROM sealed_blob WHERE entry_id = NEW.entry_id AND n = NEW.n), 0)
BEGIN SELECT RAISE(ABORT, 'sealed-blob-gap'); END;

CREATE TABLE sealed_blob_check (
  entry_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  gen INTEGER NOT NULL,
  blob_sha256 TEXT NOT NULL CHECK (${SHA256("blob_sha256")}),
  verify_kind TEXT NOT NULL CHECK (verify_kind IN ('structural','full')),
  ok INTEGER NOT NULL CHECK (ok IN (0,1)),
  holder_id TEXT NOT NULL CHECK (${HOLDER_ID("holder_id")}),
  statement TEXT NOT NULL CHECK (json_valid(statement) AND json_type(statement) = 'object'),
  signature TEXT NOT NULL CHECK (${SSH_SIGNATURE("signature")}),
  checked_at TEXT NOT NULL CHECK (${INSTANT("checked_at")}),
  CHECK (json_extract(statement, '$.n') IS n AND json_extract(statement, '$.blob_sha256') IS blob_sha256
    AND json_extract(statement, '$.verify_kind') IS verify_kind AND json_extract(statement, '$.holder') IS holder_id
    AND json_type(statement, '$.ok') = CASE ok WHEN 1 THEN 'true' ELSE 'false' END),
  ${TYPED(["entry_id", "blob_sha256", "verify_kind", "holder_id", "statement", "signature", "checked_at"], ["n", "gen", "ok"])},
  FOREIGN KEY (entry_id, n, gen) REFERENCES sealed_blob(entry_id, n, gen),
  PRIMARY KEY (entry_id, n, gen, holder_id, verify_kind)) WITHOUT ROWID;  -- one attestation of each kind per holder and blob
CREATE TRIGGER sealed_blob_check_in_scope BEFORE INSERT ON sealed_blob_check
WHEN json_extract(NEW.statement, '$.scope') IS NOT ${SCOPE}
  OR NEW.entry_id IS NOT ${SCOPE} || '-' || json_extract(NEW.statement, '$.sid')
BEGIN SELECT RAISE(ABORT, 'sealed-not-in-scope'); END;
CREATE TRIGGER sealed_blob_check_hash BEFORE INSERT ON sealed_blob_check
WHEN NEW.blob_sha256 IS NOT (SELECT blob_sha256 FROM sealed_blob WHERE entry_id = NEW.entry_id AND n = NEW.n AND gen = NEW.gen)
BEGIN SELECT RAISE(ABORT, 'sealed-blob-mismatch'); END;

-- append-only: one pair per table; sealed_version_subject keeps the guard the redaction registry generates
CREATE TRIGGER sealed_recipient_set_no_update BEFORE UPDATE ON sealed_recipient_set BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_recipient_set_no_delete BEFORE DELETE ON sealed_recipient_set BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_entry_no_update BEFORE UPDATE ON sealed_entry BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_entry_no_delete BEFORE DELETE ON sealed_entry BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_version_no_update BEFORE UPDATE ON sealed_version BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_version_no_delete BEFORE DELETE ON sealed_version BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_version_subject_redaction_only BEFORE UPDATE ON sealed_version_subject WHEN NOT (NEW.entry_id IS OLD.entry_id AND NEW.n IS OLD.n AND NEW.seq IS OLD.seq AND NEW.subject_type IS OLD.subject_type AND NEW.subject_ref IS OLD.subject_ref AND NEW.by IS OLD.by AND NEW.at IS OLD.at AND EXISTS (SELECT 1 FROM redaction_open WHERE target = OLD.subject_ref) AND NEW.subject_label IS '[redacted, see tombstone]') BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_version_subject_not_redacted BEFORE INSERT ON sealed_version_subject WHEN EXISTS (SELECT 1 FROM redaction WHERE target = NEW.subject_ref) BEGIN SELECT RAISE(ABORT, 'redacted'); END;
CREATE TRIGGER sealed_version_subject_no_delete BEFORE DELETE ON sealed_version_subject BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_blob_no_update BEFORE UPDATE ON sealed_blob BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_blob_no_delete BEFORE DELETE ON sealed_blob BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_blob_check_no_update BEFORE UPDATE ON sealed_blob_check BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_blob_check_no_delete BEFORE DELETE ON sealed_blob_check BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
