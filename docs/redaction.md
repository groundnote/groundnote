# Redaction, crypto-shredding and encryption at rest

**Status: binding (maintainer decision, 2026-11-06), built (slices R1–R7).** Written
against the code of `integrate/phase1` @ `4051ecd`. Authoritative English design for erasure,
per-scope backup keys, encryption at rest and the redaction checks of `groundnote doctor`. It aligns
with the German contract (`datenmodell.md`, sections "Endgültig löschen
mit Grabstein" and "Verschlüsselung und Krypto-Shredding"; `api-vertrag.md`, B "Endgültig löschen") and lists every departure in [Deviations](#14-deviations). It supersedes the
erasure proposal in [security/data-at-rest.md](security/data-at-rest.md). The word in code and in
this document stays `redaction`; what a person reads on the approval page says "Endgültig löschen"
(section 5.3).

**How the SQL here was checked.** The literal of migration 0006 in section 3.1 was run on 2026-11-06
against the real migrations 0001–0005 and the working-tree 0007 of `feat/structure-adoption` through
`node:sqlite` (Node 24, SQLite 3.53.4), with a throw-away fixture: 106 checks of the guards, the
apply trigger, the insert guards, the `source` rebuild and a byte scan, all passed. The literal of
ops migration 0005 in section 7 ran on the real ops migrations 0001–0004: 21 checks, all passed.
Those were scratch runs; the tests of section 13 now hold this (`test/db/redaction-triggers.test.ts`,
`test/redaction/erasure-proof.test.ts`, `test/ops/doctor-redaction.test.ts`).

## 0. Decisions in brief

| # | Decision |
|---|---|
| 1 | Content is removed, rows stay. A **tombstone** (`redaction` row) names target, time, person and a **category from an enum**, never free text and never a hash of the removed text. |
| 2 | Exactly **one** transition is allowed on history: an `AFTER INSERT` trigger on `redaction` sets the content columns of the covered rows to their redacted values and seals the tombstone in the same statement. Every other `UPDATE` and every `DELETE` on history still aborts with `append-only`. |
| 3 | Redaction is reachable **only from the approval channel, by a person with the separate right `redact`**, in two steps (signed preview, then confirmation with the target typed again). No MCP tool, no service grant, no ops route, no CLI command. A service grant with `redact` is refused. |
| 4 | `PRAGMA secure_delete = ON` and `PRAGMA temp_store = MEMORY` on **every** connection; FTS5 option `secure-delete = 1` on every FTS5 table; after a redaction `wal_checkpoint(TRUNCATE)`, full `VACUUM`, `wal_checkpoint(TRUNCATE)`. |
| 5 | Backups and exports are encrypted with a **per-scope age key** (X25519) using the npm package **`age-encryption`** (typage), through the existing commands `groundnote backup run|probe|nightly|verify`, `restore` and `export`. Plaintext copies are refused. Exports go to the scope key only. Identities come only from files under `GROUNDNOTE_KEY_DIR`, never from a backup path. |
| 6 | **Encryption at rest: an encrypted volume is a mandatory operating step.** The SQLCipher check of the contract does not hold (measured 2026-11-06, section 10); `at_rest.kind: volume` is required in `groundnote.json`, `sqlcipher` is rejected by the schema. |
| 7 | Every derived index has a hook in one static list, `DERIVED_PURGES` (section 4.2), every content column an entry in one registry, `REDACTION_COLUMNS` (section 3.2). A test counts all tables of a scope file and fails when a new table or column is classified nowhere. |

## 1. Terms

- **Target**: what a person redacts, one ref without version: `rule/<id>` (all versions),
  `source/<id>`, `entity/<id>` (all versions), `link/<id>`. A mail id holds an `@`
  (`source/mail:<a.b@example.org>`), so "without version" is checked per kind (section 3.1).
  `source/manual:<grant-id>` is **not** a target: the row holds no content and is shared by every
  manual proposal of that grant; a manual rule's text is removed through its `rule/<id>`.
- **Tombstone**: the `redaction` row of one target. **Seal**: the `redaction_seal` row that closes
  it; a tombstone is unsealed only while its own `INSERT` statement runs.
- **Redacted value**: the fixed value a content column takes (section 3.2).
- **Purge**: removal of derived copies (FTS, lexical tables, vectors, search log telemetry, WAL, free
  pages, nightly archives).
- **Journal**: the content-free copy of every tombstone in `ops.sqlite` (`redaction_log`), used to
  replay tombstones into a restored scope file.
- **Frame column**: a column a redaction never changes. **Content column**: one it removes.

## 2. What is removed and what stays

| Target | Rows covered | Content removed (→ redacted value) | Stays |
|---|---|---|---|
| `source/<id>` | `source` row | `title`, `sender`, `link`, `excerpt`, `fulltext_sha256` | `id`, `kind`, `occurred_at`, `thread`, `fetched_at`, `feeder` |
| | `source_segment` of the source | `text`, `speaker`, `heading_path` (scope 0031, D402) | `source_id`, `n`, `start_s` |
| | `source_attachment` of the source | `filename`, `external`, `text` | `source_id`, `n`, `media_type`, `size`, `text_origin` |
| | `source_auth` of the source | `from_address`, `authentication_results` | `source_id` |
| | every `rule_version` with this `source_id` | `quote`, `speaker`, `source_link` | everything else, also the statement |
| `rule/<id>` | every `rule_version` of the rule | `statement`, `quote`, `speaker`, `relations`, `keywords`, `reason`, `source_link` | `rule_id`, `version`, `kind`, `source_id`, `timestamp_s`, `said_at`, validity, `supersedes`, `superseded_by`, `status`, `changed_by`, `changed_at` |
| | every `decision` of the rule | `reason` | all other columns |
| | every `trust_ask` of the rule (scope 0052, D445, architecture.md §17.6) | `reason` | all other columns; an open ask stays open and can still be closed |
| `entity/<id>` | every `entity_version` | `name`, `aliases`, `evidence`, `reason` | `id`, `version`, `type`, `parent_id`, `status`, validity, `change`, `channel`, `changed_by`, `changed_at`; `entity_closure` |
| | every `review` with target `entity/<id>@<n>` | `reason` | all other columns |
| | every `move_request` with the entity as `entity_id`, `from_parent` or `to_parent` | `reason`, `decision_reason` | all other columns; a request on a redacted entity leaves the list and is no longer decided, neither applied nor declined (refused by `decideMoveRequest` and, since scope 0050, by `move_request_update_guard`) and no longer holds a machine's move of a part of its subtree as `large-subtree`, one to a redacted parent can only be declined (refused by `decideMoveRequest` and, since scope 0049, by `move_request_update_guard`), and a person's words on a request whose end is already redacted are stored as the marker, also in the `review` and `entity_version` the decision writes |
| | every `sealed_version_subject` with `subject_ref` `entity/<id>` (scope 0040, D419) | `subject_label` | all other columns; the copies of the name inside signed statements (`sealed_operation.statement`, `sealed_event.statement`) stay until PR 8 (architecture.md §16.4, Q16) |
| `link/<id>` | the `link` row | `reason`, `evidence` | `id`, ends, `type`, `origin`, `confidence`, validity, `created_*` |
| | every `review` with target `link/<id>` | `reason` | all other columns |

**Dependents.** The preview offers further targets; the person chooses, each becomes its own
tombstone in the same request: every link with the target as `from_ref` or `to_ref`, and for a source
also with `attachment/<source-id>#<n>` as an end (**preselected**, its reason and evidence usually
describe the target), and for a source every rule citing it (offered, not preselected: the statement
may be fine without the quote). For an entity, first every other entity of its merge group, **preselected**, with the
links touching each: the entities joined to it by confirmed `same_as` in either direction, through any number of
others (`A → B → target`, also a loop or two merges from one entity). A duplicate holds a spelling of the name, and
without its tombstone `entity_resolve` would show it once the survivor is gone. A merge confirmed after the preview
makes the POST `409 preview-outdated` (D233). At most 49 dependents are offered; more are named as a count
(`dependents_truncated`), and the person redacts them first.

**Purged in the same transaction:** section 4.

**Known residue (not removed, stays by design):**

- Ids and refs. A mail id is `mail:<RFC 5322 message-id>` and the thread is the root message-id; both
  are keys referenced everywhere and stay even when they hold a sender's name or domain (decision 6,
  section 16).
- `search_log.input_sha256` and `search_log.refs`, `feedback` (hashes and refs only, D119).
- Archives on an export volume that is not mounted, when `GROUNDNOTE_REQUIRE_MOUNTED_DIRS` is not `1`. The empty mount point
  then looks like an export folder with nothing in it, the purge says `purged`, and the archives come back with the volume.
  The image sets the variable; a host install with `backup.export_directory` on its own volume sets it too (section 4.4).
- The search terms of a search over several scopes in another scope's file, for a while (section 4.4). A row with the id of
  a row its own scope cleared stays until that file is next opened or the retry of `src/main.ts` reaches it, also across a
  crash, a replay or a lock: its id waits in `redaction_foreign_scrub`, and `doctor` warns after an hour. Not for a locked
  scope: it reports no facts, so nothing warns about its waiting ids until the lock is lifted.
- **A search term in another scope's file without such a twin** (the search found nothing in the redacted scope and held
  only a token of the removed text): only the direct run clears it, because tokens are removed content and are never
  stored. It stays when the process died between the commit and the clearing, when that scope was locked or failed
  then (`redaction-foreign-scrub-failed`), and after a replay (`redaction-foreign-scrub-skipped`). The next redaction with the same
  token clears it. These terms are what a searching person typed, no source content.
- A reader in the other file during that clearing (`redaction-foreign-scrub-failed` with code `busy`): the row is cleared,
  but the old bytes stay in free pages of that file and in its WAL until a compaction gets through. The id of a twin stays in
  `redaction_foreign_scrub` until then, and the retry tries every minute. A row hit only by a token has no such id: after
  `busy` neither the retry nor `doctor` knows it, and its bytes stay until a later compaction of that file happens to get through.
  With `litestream`, where a reader is the normal case, the id goes once the row is cleared: the pages wait for Litestream's
  checkpoint. The replica of that other scope keeps them until its retention ends, because the reseed of section 4.5 is
  asked for only in the scope of the tombstone, and nobody asks for one there.
- A restore of another scope's file from an older state can bring search terms back there, and a replay does not clear
  them (`redaction-foreign-scrub-skipped`, section 4.4).
- **The time of the clearing, measured from outside the answer.** The answer of a redaction no longer depends on another
  scope, but the clearing and its compaction run on the one thread of the service afterwards: each scope blocks every
  request for a moment (measured 2026-11-06: 0.83 s at 100,000 log rows, 4.1 s at 500,000), and a scope with a row to
  clear blocks longer than one without. A second request sent in parallel can still feel that.
- A search for removed text run **after** the redaction: the person who searches writes their own term
  into `search_log` again. The scrub of section 4.4 clears what was logged before the tombstone, and it
  cannot know what someone looks for later.
- Free text elsewhere that names the target: another rule's statement that mentions a redacted
  person is not found automatically. The person redacts that rule too. The same goes for the reasons of a move applied before
  the tombstone on its target: they stay in that entity's `entity_version` and `review` rows, which the target does not cover.
- A `SIGKILL` during `groundnote restore`: the private work folder `.<target>.restore-*` next to `--to` stays, with the
  decrypted copy in plaintext, `0700`. `SIGINT` and `SIGTERM` remove it, a `SIGKILL` cannot be caught. It lies in the
  directory the operator chose and no redaction reaches it: delete it by hand (`doctor` `stale-temp` names one in the data dir).
- What already left Groundnote: exports downloaded by a person, plaintext copies inside an operator's
  restic history from before slice R5, and text that an external judge's request carried when it was already on the
  wire as the tombstone was committed: a rerank or coverage request of stage c, a quote-support window, a relation
  verdict's two statements. Text read but not yet sent does not go: each of these builds its text before the port waits
  for a place and, after a 429/529, for its one retry (the quote judge up to 10 s together), and the port asks its
  caller right before every request whether a target the text was read from has a tombstone by now
  (`targetsSendable`, `windowSendable`), and sends nothing more if so. The quote judge (live `settle` and the approval
  rejudge) does so since D471; the relation judge (both ends), the rerank (every head and passage; one erased item
  withdraws the whole request, the search keeps a+b) and the coverage verdict since D472.
- The extraction path checks the same way since D473. A job's prompts carry the text of its source and the statements of
  the rules its packs name (up to 20 candidates and up to 200 previous entries per window); the internal runner asks the
  service before every window, and the batch before a job joins its upload, whether any of them was erased since the
  claim. An erased source ends the job `skipped(source-redacted)`; an erased rule alone releases the claim, so a later
  claim builds the packs without it: the candidate search drops an erased head (no fall-back to the rule it superseded),
  and the claim drops any erased rule before it renders, so a release does not repeat. Neither sends more, what was sent is booked once, the attempt's outputs are dropped,
  and a batch left empty sends nothing.
  **Remaining limit (D473):** the external runner's prompts leave the server with the claim, every window at once; the
  server can only check at delivery, where an erased source ends the job unread; an erased candidate's statement was out
  with the claim already. A retry would send the source and the same packs again: the delivery that would grant it
  checks first, and a source erased before that check ends the job `skipped(source-redacted)`, a rule erased before it
  releases the claim instead. What remains is every send of the external runner after the server's last check: the first
  send, and a retry granted before the erasure, which the runner sends with the same packs. Its contract stays unchanged.
- A restore in which `ops.sqlite` predates the redaction: the journal does not know it (section 7).
- The `eingang` buffer of the contract does not exist before Phase 4; when it lands it gets a hook.

## 3. Schema

### 3.1 Migrations

| File | Contents |
|---|---|
| `src/db/migrations/scope/0006-redaction.ts` | The only scope migration of this slice: FTS5 secure delete with `afterCommit: "vacuum"`, tombstone tables, guards, apply trigger, insert guards, `entity_version_rules` with the redacted-child exception, rebuild of `search_log` and `feedback`. |
| `src/db/migrations/ops/0005-redaction-keys.ts` | `redact` guard on `grant`, journal, purge state, key registry, `backup_state` columns (section 7). |

The numbers are fixed: `0007` belongs to structure adoption, `0008` to the feeders, `0009` to agent UX,
so `feat/redaction` merges before them. Until it merges, slices R1 and R2 may both edit
`0006-redaction.ts` (R1 starts it with the FTS5 part, R2 completes it); nothing of it is released in
between. `Migration` in `src/db/migrate.ts` gains `afterCommit?: "vacuum"`.

Literal of `0006-redaction.ts` (the marker appears as a literal, because a trigger cannot bind
parameters):

<!-- sql:0006 -->
```sql
-- FTS5 secure delete, then a merge so tokens deleted before the option are gone as well
INSERT INTO rule_fts(rule_fts, rank) VALUES('secure-delete', 1);
INSERT INTO rejected_fts(rejected_fts, rank) VALUES('secure-delete', 1);
INSERT INTO lex_word(lex_word, rank) VALUES('secure-delete', 1);
INSERT INTO lex_stem(lex_stem, rank) VALUES('secure-delete', 1);
INSERT INTO lex_tri(lex_tri, rank) VALUES('secure-delete', 1);
INSERT INTO entity_fts(entity_fts, rank) VALUES('secure-delete', 1);
INSERT INTO rule_fts(rule_fts) VALUES('optimize');
INSERT INTO rejected_fts(rejected_fts) VALUES('optimize');
INSERT INTO lex_word(lex_word) VALUES('optimize');
INSERT INTO lex_stem(lex_stem) VALUES('optimize');
INSERT INTO lex_tri(lex_tri) VALUES('optimize');
INSERT INTO entity_fts(entity_fts) VALUES('optimize');

-- tombstones
CREATE TABLE redaction (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,                                -- <scope>-t<nnnn>, never reused
  target TEXT NOT NULL CHECK (target GLOB 'rule/*' OR target GLOB 'source/*'
                              OR target GLOB 'entity/*' OR target GLOB 'link/*'),
  category TEXT NOT NULL CHECK (category IN ('erasure-request','confidential','capture-error','other')),
  decided_by TEXT NOT NULL CHECK (decided_by GLOB 'person:*'),
  decided_by_identity TEXT NOT NULL,
  redacted_at TEXT NOT NULL CHECK (redacted_at GLOB '????-??-??T??:??:??*Z'),
  CHECK (target GLOB 'source/*' OR target NOT GLOB '*@*'), -- a mail id holds an @; rule, entity and link refs carry no version
  CHECK (target NOT GLOB 'source/manual:*'));
CREATE UNIQUE INDEX redaction_once ON redaction(target);
CREATE TRIGGER redaction_in_scope BEFORE INSERT ON redaction
WHEN NEW.id IS NOT (SELECT scope FROM meta) || '-t' || printf('%04d', NEW.seq)
BEGIN SELECT RAISE(ABORT, 'redaction-id-not-in-scope'); END;

CREATE TABLE redaction_seal (redaction_seq INTEGER PRIMARY KEY REFERENCES redaction(seq));
CREATE VIEW redaction_open AS SELECT r.target FROM redaction r
  WHERE NOT EXISTS (SELECT 1 FROM redaction_seal s WHERE s.redaction_seq = r.seq);

CREATE TRIGGER redaction_no_update BEFORE UPDATE ON redaction BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER redaction_no_delete BEFORE DELETE ON redaction BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER redaction_seal_no_update BEFORE UPDATE ON redaction_seal BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER redaction_seal_no_delete BEFORE DELETE ON redaction_seal BEGIN SELECT RAISE(ABORT, 'append-only'); END;

-- the guards: generated from REDACTION_COLUMNS
DROP TRIGGER source_no_update;
DROP TRIGGER source_segment_no_update;
DROP TRIGGER source_attachment_no_update;
DROP TRIGGER source_auth_no_update;
DROP TRIGGER rule_version_no_update;
DROP TRIGGER decision_no_update;
DROP TRIGGER entity_version_no_update;
DROP TRIGGER review_no_update;
DROP TRIGGER link_end_once;

CREATE TRIGGER source_redaction_only BEFORE UPDATE ON source WHEN NOT (
  NEW.id IS OLD.id AND NEW.kind IS OLD.kind AND NEW.occurred_at IS OLD.occurred_at AND NEW.thread IS OLD.thread
  AND NEW.fetched_at IS OLD.fetched_at AND NEW.feeder IS OLD.feeder
  AND EXISTS (SELECT 1 FROM redaction_open WHERE target = 'source/' || OLD.id)
  AND NEW.title IS (CASE WHEN OLD.title IS NULL THEN NULL ELSE '[redacted, see tombstone]' END)
  AND NEW.sender IS NULL AND NEW.link IS NULL
  AND NEW.excerpt IS (CASE WHEN OLD.excerpt IS NULL THEN NULL ELSE '[redacted, see tombstone]' END)
  AND NEW.fulltext_sha256 IS (CASE WHEN OLD.fulltext_sha256 IS NULL THEN NULL ELSE '' END))
BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TRIGGER source_segment_redaction_only BEFORE UPDATE ON source_segment WHEN NOT (
  NEW.source_id IS OLD.source_id AND NEW.n IS OLD.n AND NEW.start_s IS OLD.start_s
  AND EXISTS (SELECT 1 FROM redaction_open WHERE target = 'source/' || OLD.source_id)
  AND NEW.speaker IS NULL AND NEW.text IS '[redacted, see tombstone]')
BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TRIGGER source_attachment_redaction_only BEFORE UPDATE ON source_attachment WHEN NOT (
  NEW.source_id IS OLD.source_id AND NEW.n IS OLD.n AND NEW.media_type IS OLD.media_type AND NEW.size IS OLD.size
  AND NEW.text_origin IS OLD.text_origin
  AND EXISTS (SELECT 1 FROM redaction_open WHERE target = 'source/' || OLD.source_id)
  AND NEW.filename IS '[redacted, see tombstone]' AND NEW.external IS NULL
  AND NEW.text IS (CASE WHEN OLD.text IS NULL THEN NULL ELSE '[redacted, see tombstone]' END))
BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TRIGGER source_auth_redaction_only BEFORE UPDATE ON source_auth WHEN NOT (
  NEW.source_id IS OLD.source_id
  AND EXISTS (SELECT 1 FROM redaction_open WHERE target = 'source/' || OLD.source_id)
  AND NEW.from_address IS 'redacted@redacted.invalid'
  AND NEW.authentication_results IS '["[redacted, see tombstone]"]')
BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TRIGGER rule_version_redaction_only BEFORE UPDATE ON rule_version WHEN NOT (
  NEW.rule_id IS OLD.rule_id AND NEW.version IS OLD.version AND NEW.kind IS OLD.kind
  AND NEW.source_id IS OLD.source_id AND NEW.timestamp_s IS OLD.timestamp_s AND NEW.said_at IS OLD.said_at
  AND NEW.valid_from IS OLD.valid_from AND NEW.valid_until IS OLD.valid_until
  AND NEW.supersedes IS OLD.supersedes AND NEW.superseded_by IS OLD.superseded_by
  AND NEW.status IS OLD.status AND NEW.changed_by IS OLD.changed_by AND NEW.changed_at IS OLD.changed_at
  AND (
    (EXISTS (SELECT 1 FROM redaction_open WHERE target = 'rule/' || OLD.rule_id)
      AND NEW.statement IS '[redacted, see tombstone]' AND NEW.quote IS '[redacted, see tombstone]'
      AND NEW.source_link IS NULL AND NEW.speaker IS NULL AND NEW.relations IS '[]' AND NEW.keywords IS '[]'
      AND NEW.reason IS '[redacted, see tombstone]')
    OR
    (EXISTS (SELECT 1 FROM redaction_open WHERE target = 'source/' || OLD.source_id)
      AND NEW.statement IS OLD.statement AND NEW.relations IS OLD.relations
      AND NEW.keywords IS OLD.keywords AND NEW.reason IS OLD.reason
      AND NEW.quote IS '[redacted, see tombstone]' AND NEW.source_link IS NULL AND NEW.speaker IS NULL)))
BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TRIGGER decision_redaction_only BEFORE UPDATE ON decision WHEN NOT (
  NEW.id IS OLD.id AND NEW.rule_id IS OLD.rule_id AND NEW.version IS OLD.version AND NEW.kind IS OLD.kind
  AND NEW.origin IS OLD.origin AND NEW.decided_by IS OLD.decided_by
  AND NEW.decided_by_identity IS OLD.decided_by_identity AND NEW.decided_at IS OLD.decided_at
  AND NEW.new_version IS OLD.new_version AND NEW.mode IS OLD.mode AND NEW.classification_id IS OLD.classification_id
  AND EXISTS (SELECT 1 FROM redaction_open WHERE target = 'rule/' || OLD.rule_id)
  AND NEW.reason IS '[redacted, see tombstone]')
BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TRIGGER entity_version_redaction_only BEFORE UPDATE ON entity_version WHEN NOT (
  NEW.id IS OLD.id AND NEW.version IS OLD.version AND NEW.type IS OLD.type AND NEW.parent_id IS OLD.parent_id
  AND NEW.status IS OLD.status AND NEW.valid_from IS OLD.valid_from AND NEW.valid_to IS OLD.valid_to
  AND NEW.change IS OLD.change AND NEW.channel IS OLD.channel
  AND NEW.changed_by IS OLD.changed_by AND NEW.changed_at IS OLD.changed_at
  AND EXISTS (SELECT 1 FROM redaction_open WHERE target = 'entity/' || OLD.id)
  AND NEW.name IS '[redacted, see tombstone]' AND NEW.aliases IS '[]' AND NEW.evidence IS NULL
  AND NEW.reason IS '[redacted, see tombstone]')
BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TRIGGER link_update_guard BEFORE UPDATE ON link WHEN NOT (
  NEW.seq IS OLD.seq AND NEW.id IS OLD.id AND NEW.from_ref IS OLD.from_ref AND NEW.to_ref IS OLD.to_ref
  AND NEW.type IS OLD.type AND NEW.origin IS OLD.origin AND NEW.confidence IS OLD.confidence
  AND NEW.valid_from IS OLD.valid_from AND NEW.created_at IS OLD.created_at AND NEW.created_by IS OLD.created_by
  AND (
    (OLD.valid_to IS NULL AND NEW.valid_to IS NOT NULL
      AND NEW.reason IS OLD.reason AND NEW.evidence IS OLD.evidence)
    OR
    (NEW.valid_to IS OLD.valid_to
      AND EXISTS (SELECT 1 FROM redaction_open WHERE target = 'link/' || OLD.id)
      AND NEW.reason IS (CASE WHEN OLD.reason IS NULL THEN NULL ELSE '[redacted, see tombstone]' END)
      AND NEW.evidence IS NULL)))
BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TRIGGER review_redaction_only BEFORE UPDATE ON review WHEN NOT (
  NEW.seq IS OLD.seq AND NEW.id IS OLD.id AND NEW.target IS OLD.target AND NEW.verdict IS OLD.verdict
  AND NEW.decided_by IS OLD.decided_by AND NEW.decided_by_identity IS OLD.decided_by_identity
  AND NEW.decided_at IS OLD.decided_at AND NEW.new_version IS OLD.new_version
  AND EXISTS (SELECT 1 FROM redaction_open WHERE (OLD.target = target
              OR substr(OLD.target, 1, length(target) + 1) = target || '@'))
  AND NEW.reason IS '[redacted, see tombstone]')
BEGIN SELECT RAISE(ABORT, 'append-only'); END;

-- the one transition: generated from REDACTION_COLUMNS
CREATE TRIGGER redaction_apply AFTER INSERT ON redaction BEGIN
  UPDATE source SET title = CASE WHEN title IS NULL THEN NULL ELSE '[redacted, see tombstone]' END, sender = NULL, link = NULL,
         excerpt = CASE WHEN excerpt IS NULL THEN NULL ELSE '[redacted, see tombstone]' END,
         fulltext_sha256 = CASE WHEN fulltext_sha256 IS NULL THEN NULL ELSE '' END
   WHERE NEW.target = 'source/' || id;
  UPDATE source_segment SET speaker = NULL, text = '[redacted, see tombstone]' WHERE NEW.target = 'source/' || source_id;
  UPDATE source_attachment SET filename = '[redacted, see tombstone]', external = NULL,
         text = CASE WHEN text IS NULL THEN NULL ELSE '[redacted, see tombstone]' END
   WHERE NEW.target = 'source/' || source_id;
  UPDATE source_auth SET from_address = 'redacted@redacted.invalid',
         authentication_results = '["[redacted, see tombstone]"]' WHERE NEW.target = 'source/' || source_id;
  UPDATE rule_version SET statement = '[redacted, see tombstone]', quote = '[redacted, see tombstone]', source_link = NULL, speaker = NULL,
         relations = '[]', keywords = '[]', reason = '[redacted, see tombstone]'
   WHERE NEW.target = 'rule/' || rule_id;
  UPDATE rule_version SET quote = '[redacted, see tombstone]', source_link = NULL, speaker = NULL
   WHERE NEW.target = 'source/' || source_id;
  UPDATE decision SET reason = '[redacted, see tombstone]' WHERE NEW.target = 'rule/' || rule_id AND reason IS NOT NULL;
  UPDATE entity_version SET name = '[redacted, see tombstone]', aliases = '[]', evidence = NULL,
         reason = '[redacted, see tombstone]' WHERE NEW.target = 'entity/' || id;
  UPDATE link SET reason = CASE WHEN reason IS NULL THEN NULL ELSE '[redacted, see tombstone]' END, evidence = NULL
   WHERE NEW.target = 'link/' || id;
  UPDATE review SET reason = '[redacted, see tombstone]'
   WHERE (target = NEW.target OR substr(target, 1, length(NEW.target) + 1) = NEW.target || '@') AND reason IS NOT NULL;
  INSERT INTO redaction_seal (redaction_seq) VALUES (NEW.seq);
END;

-- writes to redacted targets
CREATE TRIGGER source_not_redacted BEFORE INSERT ON source
WHEN EXISTS (SELECT 1 FROM redaction WHERE target = 'source/' || NEW.id)
BEGIN SELECT RAISE(ABORT, 'redacted'); END;
CREATE TRIGGER source_segment_not_redacted BEFORE INSERT ON source_segment
WHEN EXISTS (SELECT 1 FROM redaction WHERE target = 'source/' || NEW.source_id)
BEGIN SELECT RAISE(ABORT, 'redacted'); END;
CREATE TRIGGER source_attachment_not_redacted BEFORE INSERT ON source_attachment
WHEN EXISTS (SELECT 1 FROM redaction WHERE target = 'source/' || NEW.source_id)
BEGIN SELECT RAISE(ABORT, 'redacted'); END;
CREATE TRIGGER source_auth_not_redacted BEFORE INSERT ON source_auth
WHEN EXISTS (SELECT 1 FROM redaction WHERE target = 'source/' || NEW.source_id)
BEGIN SELECT RAISE(ABORT, 'redacted'); END;
CREATE TRIGGER rule_version_not_redacted BEFORE INSERT ON rule_version BEGIN
  SELECT RAISE(ABORT, 'redacted') WHERE EXISTS (SELECT 1 FROM redaction WHERE target = 'rule/' || NEW.rule_id);
  SELECT RAISE(ABORT, 'redacted') WHERE NEW.status IN ('proposed','confirmed') AND EXISTS (SELECT 1 FROM redaction
    WHERE target = 'source/' || NEW.source_id OR target = 'rule/' || NEW.supersedes);
END;
CREATE TRIGGER decision_not_redacted BEFORE INSERT ON decision
WHEN EXISTS (SELECT 1 FROM redaction WHERE target = 'rule/' || NEW.rule_id)
BEGIN SELECT RAISE(ABORT, 'redacted'); END;
CREATE TRIGGER entity_version_not_redacted BEFORE INSERT ON entity_version BEGIN
  SELECT RAISE(ABORT, 'redacted') WHERE EXISTS (SELECT 1 FROM redaction WHERE target = 'entity/' || NEW.id);
  SELECT RAISE(ABORT, 'redacted') WHERE NEW.parent_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM redaction WHERE target = 'entity/' || NEW.parent_id)
    AND NEW.parent_id IS NOT (SELECT parent_id FROM entity_version WHERE id = NEW.id AND version = NEW.version - 1);
END;
CREATE TRIGGER link_not_redacted BEFORE INSERT ON link BEGIN
  SELECT RAISE(ABORT, 'redacted') WHERE EXISTS (SELECT 1 FROM redaction WHERE target IN (NEW.from_ref, NEW.to_ref));
  SELECT RAISE(ABORT, 'redacted') WHERE EXISTS (SELECT 1 FROM source_attachment a
    JOIN redaction x ON x.target = 'source/' || a.source_id
    WHERE 'attachment/' || a.source_id || '#' || a.n IN (NEW.from_ref, NEW.to_ref));
END;
CREATE TRIGGER review_not_redacted BEFORE INSERT ON review
WHEN EXISTS (SELECT 1 FROM redaction WHERE (NEW.target = target
             OR substr(NEW.target, 1, length(target) + 1) = target || '@'))
BEGIN SELECT RAISE(ABORT, 'redacted'); END;

-- a redacted child can never be archived, so it must not block its parent
DROP TRIGGER entity_version_rules;
CREATE TRIGGER entity_version_rules BEFORE INSERT ON entity_version BEGIN
  SELECT RAISE(ABORT, 'version-gap') WHERE NEW.version <>
    1 + coalesce((SELECT max(version) FROM entity_version WHERE id = NEW.id), 0);
  SELECT RAISE(ABORT, 'invalid-transition') WHERE (NEW.version = 1) <> (NEW.change = 'create');
  SELECT RAISE(ABORT, 'terminal-state') WHERE
    (SELECT status FROM entity_version WHERE id = NEW.id AND version = NEW.version - 1) = 'archived';
  SELECT RAISE(ABORT, 'invalid-transition') WHERE NEW.change = 'confirm' AND
    (SELECT status FROM entity_version WHERE id = NEW.id AND version = NEW.version - 1) <> 'unconfirmed';
  SELECT RAISE(ABORT, 'invalid-transition') WHERE NEW.change IN ('move','update') AND NEW.status IS NOT
    (SELECT status FROM entity_version WHERE id = NEW.id AND version = NEW.version - 1);
  SELECT RAISE(ABORT, 'state-changed') WHERE NEW.change IN ('confirm','archive') AND EXISTS (
    SELECT 1 FROM entity_version p WHERE p.id = NEW.id AND p.version = NEW.version - 1 AND (p.type IS NOT NEW.type
      OR p.name IS NOT NEW.name OR p.aliases IS NOT NEW.aliases OR p.parent_id IS NOT NEW.parent_id));
  SELECT RAISE(ABORT, 'cycle') WHERE NEW.parent_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM entity_closure WHERE ancestor_id = NEW.id AND descendant_id = NEW.parent_id);
  SELECT RAISE(ABORT, 'parent-archived') WHERE NEW.status <> 'archived' AND NEW.parent_id IS NOT NULL
    AND (SELECT status FROM entity_current WHERE id = NEW.parent_id) = 'archived';
  SELECT RAISE(ABORT, 'has-children') WHERE NEW.status = 'archived' AND EXISTS (
    SELECT 1 FROM entity_closure c JOIN entity_current k ON k.id = c.descendant_id
    WHERE c.ancestor_id = NEW.id AND c.depth = 1 AND k.status <> 'archived'
      AND NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'entity/' || k.id));
END;

-- search_log and feedback: procedure of 0004, operations redact, preview_redaction, read_source added
CREATE TABLE search_log_new (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL, grant_id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('mcp','api','approval','proactive','task')),
  operation TEXT NOT NULL CHECK (operation IN ('search','read_rule','list_rules','provenance',
    'propose','list_proposals','list_rejected','decide','store_source','feedback','list_scopes','status',
    'resolve_entity','read_entity','create_entity','move_entity','update_entity','propose_link','list_links',
    'list_structure','review_structure','archive_entity','export','retract','list_exceptions','list_auto',
    'read_source','preview_redaction','redact')),
  outcome INTEGER NOT NULL,
  cross_scope INTEGER NOT NULL CHECK (cross_scope IN (0,1)),
  refs TEXT NOT NULL CHECK (json_valid(refs)),
  terms TEXT, variants TEXT, stages TEXT,
  input_sha256 TEXT,
  CHECK (operation <> 'search' OR (terms IS NOT NULL AND variants IS NOT NULL AND stages IS NOT NULL)));
INSERT INTO search_log_new (id, at, grant_id, channel, operation, outcome, cross_scope, refs, terms, variants, stages, input_sha256)
  SELECT id, at, grant_id, channel, operation, outcome, cross_scope, refs, terms, variants, stages, input_sha256 FROM search_log;
CREATE TABLE feedback_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  search_id TEXT NOT NULL REFERENCES search_log_new(id),
  ref TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('relevant','irrelevant','missing')),
  given_by TEXT NOT NULL, given_at TEXT NOT NULL);
INSERT INTO feedback_new (id, search_id, ref, verdict, given_by, given_at)
  SELECT id, search_id, ref, verdict, given_by, given_at FROM feedback;
DELETE FROM sqlite_sequence WHERE name = 'feedback_new';
INSERT INTO sqlite_sequence (name, seq) SELECT 'feedback_new', seq FROM sqlite_sequence WHERE name = 'feedback';
DROP TABLE feedback;
DROP TABLE search_log;
ALTER TABLE search_log_new RENAME TO search_log;
ALTER TABLE feedback_new RENAME TO feedback;
```

**Why one `search_log` rebuild here.** Its CHECK names every operation. `redact` and
`preview_redaction` need it; `read_source` (D92) joins now so the rebuild happens once, and
`GET /v1/sources/:id` then writes a `search_log` row (refs `[source/<id>]` when found, `[]` for a
404) instead of its process log line `source-read` (D119). `export` is in the CHECK since 0002; only
the sentence in D71 is outdated. `search_log` has no append-only trigger; the rows keep their ids, and
`sqlite_sequence` of `feedback` is carried over as in 0004.

A tombstone may name a target that does not exist in this file (replay into an older restored state,
section 7): it then blocks the target from being created again, for example a feeder re-delivering
the redacted mail. Whether a *new* redaction names an existing target is checked in code
(`404 not-found`). Rule, entity and link ids can go missing this way too: a rule created after the last
probe and redacted afterwards has a tombstone, and an older copy restored with the journal lacks its row;
`backup_state.version_count` only locks a file that holds fewer rows than the count remembered. So the
allocators of rule, entity and link (`nextSeq` in `src/domain/redacted.ts`) count above `max(seq)` **and**
above the number in every tombstone target of their kind: a number that was given out and redacted is
never given out again, and a new row cannot run into a tombstone. Source ids have no allocator.

### 3.2 Redacted values and the registry

The CHECKs of the migrations forbid `NULL` and `''` in several content columns (`statement` 10–500
characters, `quote` ≥ 20, segment `text` non-empty, entity `name` 1–200, `reason` non-blank,
`source_auth.from_address` lowercase with an `@`, `authentication_results` a JSON array of 1–20).
Rebuilding the append-only tables to relax them would need `foreign_keys = OFF` outside a transaction
and dropping their guards; instead each column has one fixed redacted value that satisfies the
existing CHECKs:

| Rule | Value | Columns |
|---|---|---|
| `NULLIFY` | `NULL` | `source.sender`, `source.link`, `source_segment.speaker`, `source_segment.heading_path`, `source_version_segment.heading_path`, `source_attachment.external`, `rule_version.speaker`, `rule_version.source_link`, `entity_version.evidence`, `link.evidence` |
| `MARK` | `NULL` stays `NULL`, anything else → `REDACTED_TEXT` | `source.title`, `source.excerpt`, `source_segment.text`, `source_attachment.filename`, `source_attachment.text`, `rule_version.statement`, `rule_version.quote`, `rule_version.reason`, `decision.reason`, `entity_version.name`, `entity_version.reason`, `link.reason`, `review.reason`, `move_request.reason`, `move_request.decision_reason` |
| `EMPTY_ARRAY` | `'[]'` | `rule_version.relations`, `rule_version.keywords`, `entity_version.aliases` |
| `EMPTY` | `NULL` stays `NULL`, anything else → `''` | `source.fulltext_sha256` |
| `ADDRESS` | `REDACTED_ADDRESS` | `source_auth.from_address` |
| `RESULTS` | `REDACTED_RESULTS` | `source_auth.authentication_results` |

`REDACTED_TEXT = '[redacted, see tombstone]'` (25 characters, ASCII),
`REDACTED_ADDRESS = 'redacted@redacted.invalid'`, `REDACTED_RESULTS = '["[redacted, see tombstone]"]'`.
`REDACTED_TEXT` is never indexed: `ftsRow` maps it to `''`, and a redacted rule has no index rows at
all. `embeddingText` never sees it, because a redacted rule is not embedded (section 4.3).

**The registry** is the extension point for later tables. It lists every column of every table a
tombstone can reach, per table and column, frame columns included. The apply trigger and the guards
are generated from it.

```ts
// src/db/redaction-columns.ts (owner: schema; no imports except types, so `db/fts.ts` and tests may read it)
export const REDACTED_TEXT = "[redacted, see tombstone]";
export const REDACTED_ADDRESS = "redacted@redacted.invalid";
export const REDACTED_RESULTS = '["[redacted, see tombstone]"]';

export type TargetKind = "rule" | "source" | "entity" | "link";
export type RedactionRule = "NULLIFY" | "MARK" | "EMPTY_ARRAY" | "EMPTY" | "ADDRESS" | "RESULTS";

export interface RedactionColumn {
  name: string;
  /** Absent: frame column, never changed. Otherwise the rule per target kind that removes it. */
  removedBy?: Partial<Record<TargetKind, RedactionRule>>;
  /** The column can hold `NULL`, so `MARK` and `EMPTY` must keep it. The test compares with `notnull`. */
  nullable?: true;
  /** A frame column only `otherUpdate` of the table may change; a redaction leaves it alone. */
  changedByOtherUpdate?: true;
}

export interface RedactionTable {
  table: string;
  /** Every column of the table, `PRAGMA table_xinfo` order. The test compares the names. */
  columns: readonly RedactionColumn[];
  /** Tombstone target of a row per kind; `row` is `OLD.`, `NEW.` or empty, `t` the tombstone's target expression. */
  covers: Partial<Record<TargetKind, (t: string, row: string) => string>>;
  /** Non-redaction update the table keeps, as SQL over OLD/NEW; the guard is then `<table>_update_guard`. */
  otherUpdate?: string;
  /** Verbatim body of `<table>_not_redacted` where "a tombstone covers the row" is not enough (rule_version, entity_version, link). */
  insertGuardBody?: string;
}

export const REDACTION_COLUMNS: readonly RedactionTable[] = [
  { table: "source", covers: { source: (t, r) => `${t} = 'source/' || ${r}id` }, columns: [
      { name: "id" }, { name: "kind" }, { name: "title", removedBy: { source: "MARK" } }, { name: "occurred_at" },
      { name: "sender", removedBy: { source: "NULLIFY" } }, { name: "thread" }, { name: "link", removedBy: { source: "NULLIFY" } },
      { name: "excerpt", removedBy: { source: "MARK" } }, { name: "fulltext_sha256", removedBy: { source: "EMPTY" } },
      { name: "fetched_at" }, { name: "feeder" } ] },
  // source_segment, source_attachment, source_auth, rule_version (rule and source), decision (rule),
  // entity_version (entity), link (link, otherUpdate = end once), review (entity and link, prefix match)
];

/** Trigger texts of the registry: `apply` is `redaction_apply`; one update guard and one insert guard per table. */
export function redactionSql(tables: readonly RedactionTable[]): {
  apply: string; updateGuards: Record<string, string>; insertGuards: Record<string, string>;
};
```

**The literal in a migration stays valid, and it is not the current truth.** A migration is frozen
once merged, because a file at that version must always migrate to the same schema; it therefore
stores the generator's output as text and imports nothing from the registry. The current truth is the
end state after the last migration. `test/db/redaction-schema.test.ts` builds a fresh file with all
migrations and compares `sqlite_master.sql` of `redaction_apply` and of every guard with
`redactionSql(REDACTION_COLUMNS)` (whitespace normalized) and `PRAGMA table_xinfo` of every group 1
table with the registry's column names, so an `ADD COLUMN` without an entry fails too. When the registry changes without a
migration, or a migration without the registry, the test fails and prints the expected text.

**Classification of every table of a scope file** (`PRAGMA table_list`, types `table` and `virtual`;
FTS5 shadow tables have type `shadow` and belong to their virtual table; SQLite's own `sqlite_*` tables hold
no content and are not listed). The test enforces this list:
a table in none of the four groups fails it, and every TEXT column of a group 1 table must be listed in
the registry.

| Group | Table | Column treatment |
|---|---|---|
| 1 content | `source`, `source_segment`, `source_attachment`, `source_auth`, `rule_version`, `decision`, `entity_version`, `link`, `review`, `sealed_version_subject` (scope 0040, D419), `trust_ask` (scope 0052, D445) | Registry. Frame columns as in section 2; content columns as in the rule table. |
| 2 frame (no content of a target) | `meta` (`scope`, `created_at`) | ids, times |
| | `rule` (`id`, `created_at`, `created_by`), `entity` (`id`, `scope`, `created_at`, `created_by`), `entity_closure` (`ancestor_id`, `descendant_id`) | ids, times, grant ids |
| | `classification` (`rule_id`, `ruleset`, `mode`, `classes`, `exceptions`, `patterns`, `detector`, `sender`, `sender_basis`, `model`, `outcome`, `reasons`, `basis`, `classified_at`, `trust`, `trust_bases` (scope 0055)) | ids from the ruleset only: `patterns` and `classes` are pattern and class ids, `detector` is `<signal-id>@<field>`, `sender_basis` an enum, `basis` is `exception:<id>`, `class-review:<id>` and the like (`src/decision/policy/classify.ts`, `resolve.ts`, `sender.ts`); no text of the rule |
| | `secret_finding` (`source_id`, `ruleset`, `patterns`, `grant_id`, `channel`, `found_at`) | ids, no text (D78) |
| | `source_sighting` (`source_id`, `source_version`, `feeder`, `mailbox`, `folder`, `first_seen_at`, scope 0055; `proof`, scope 0060; `text_form`, scope 0061; architecture.md §17.3) | ids, the feeder's own mailbox, a folder, a time, the proof and the text form as enums; no text of the source |
| | `quote_supported` (`rule_id`, `rule_version`, `source_version`, `judged_at`, scope 0062; architecture.md §17.5) | ids and a time: the quote judge's kept `supported`, no text of the rule |
| | `quote_rejudge` (`rule_id`, `rule_version`, `source_version`, `window_from`, `verdict`, `judged_at`), `quote_rejudge_run` (`finished_at`, `after_seq`, `examined`, `judged`, `supported`, `halted`), scope 0069; D470 | ids, enums, counts and times: the rejudge's answers per rule and source version and its runs, no text of the rule or the window; append-only, so a rule's or a source's tombstone leaves them, like `quote_supported` |
| | `auto_sample_judgement` (`sample_id`, `rule_id`, `source_version`, `verdict`, `reason`, `evidence_field`, `evidence_segment`, `evidence_start`, `evidence_end`, `judged_at`; `run`, scope 0071, D490), `auto_sample_judge_run` (`finished_at`, `examined`, `judged`, `failed`, `halted`), scope 0070; D479 | ids, enums, positions, counts and times: the sample judge's class, reason and evidence position per sampled item and its runs (`run` is the external runner's id of its run, letters, digits, `_` and `-`), never the model's text or the window; append-only, so a rule's or a source's tombstone leaves it, and a position into an erased source points at nothing readable |
| | `approval_rerun` (`started_at`, `started_by`, `mode`, `ruleset`), `approval_rerun_adoption` (`rule_id`), scope 0066; approval-modes.md §2, D455 | ids, enums, a ruleset id and a time: the approval reruns and the adoptions each wrote, no text of the rule |
| | `auto_sample` (`week`, `drawn_at`), `auto_sample_item` (`rule_id`), `sample_brake_release` (`released_at`, `released_by`, `released_by_identity`, `reason`), scope 0067; approval-modes.md §2 row 4b, D458 | ids, counts and times: the weekly samples and the adoptions drawn, no text of the rule; a release keeps the person and the operator's own secret-scanned reason, like a `decision` |
| | `discard_policy` (`drafted_at`, `exception`, `source_ids`, `source_kind`, `proposal_kind`, `extracted_before`, `action`, `policy_sha256`), `discard_policy_withdrawal` (`withdrawn_at`, `withdrawn_by`), `discard_policy_attestation` (`attested_at`, `attested_by`, `attested_by_identity`, `via`, `policy_sha256`, `match_sha256`), `discard_policy_member` (`rule_id`), `discard_policy_revocation` (`revoked_at`, `revoked_by`, `revoked_by_identity`, `via`), `discard_policy_run` (`started_at`, `started_by`), `discard_policy_rejection` (`rule_id`), scope 0068; approval-modes.md §17, D465 | ids, enums, hashes, counts and times: the discard policies (source ids, never source text), their withdrawal, the person's attestation with the set it binds and revocation (their grant and e-mail, like a `decision`), the runs and the rejections each wrote, no text of a rule |
| | `redaction` (`id`, `target`, `category`, `decided_by`, `decided_by_identity`, `redacted_at`), `redaction_seal` | the tombstone itself |
| | `feedback` (`search_id`, `ref`, `verdict`, `given_by`, `given_at`) | refs only |
| | sealed entries until PR 8 (scope 0040, D419, architecture.md §16.4): `sealed_recipient_set` (`tier`, `statement`, `signature`, `signer_fingerprint`, `received_at`), `sealed_entry` (`id`, `kind`, `form`, `origin`, `created_at`, `created_by`), `sealed_version` (`entry_id`, `valid_until`, `document_date`, `media_type`, `created_at`, `created_by`), `sealed_blob` (`entry_id`, `tier`, `blob`, `blob_sha256`), `sealed_blob_check` (`entry_id`, `blob_sha256`, `verify_kind`, `holder_id`, `statement`, `signature`, `checked_at`) | ids, enums, times, signed statements about ciphertext and the age file; never a value or a hash over one (S2); plain `_no_update` and `_no_delete` |
| 3 log | `search_log` (`id`, `at`, `grant_id`, `channel`, `operation`, `outcome`, `cross_scope`, `refs`, `input_sha256` frame; `terms`, `variants`, `stages` scrubbed by `src/redaction/purge.ts`, section 4.4) | |
| 4 derived, with a hook in `DERIVED_PURGES` | `vec_rule` (`model`, `text_sha256`, `embedded_at`, `vector`), `rule_fts`, `rejected_fts` (`keywords`, `statement`, `relations`, `quote`), `lex_word`, `lex_stem` (same columns), `lex_tri` (`body`), `lex_doc` (`status`, `valid_from`, `valid_until`), `lex_meta` (`key`, `value`: a build fingerprint), `lex_word_vocab`, `lex_stem_vocab` (fts5vocab views of `lex_word`, `lex_stem`), `entity_fts` (`name`, `aliases`), `source_reading` (`source_id`, `form`, `value`), the passage index (D403): `passage` (`source_id`, `title`, `heading_path`, `text`, `text_sha256`, `edited_at`), `lex_passage_word`, `lex_passage_stem`, `lex_passage_tri`, `lex_passage_doc`, `lex_passage_meta`, `lex_passage_word_vocab`, `lex_passage_stem_vocab`, `vec_passage`; the quote-support hold: `proposal_wait`, `proposal_key` (`source_id`, `quote_sha256`, `kind`, `rule_id`); the pair keys of scope 0075 (P-10703): `statement_key` (`rule_id`, `key_hash`), `statement_key_mark` (a rowid and a key version) | rows deleted or re-derived |

**Classification of `ops.sqlite`.** No table holds content of a target; `test/db/redaction-schema.test.ts`
lists them too. `meta`; `grant` (`id`, `kind`, `auth`, `identity`, `scopes`, `rights`, `label`, times:
operator data); `backup_state` (`scope`, times, `verify_result`, `probe_result`: check names, rule ids
and codes, no text; `verified_counts`, `export_sha256`); `backup_run` (`result`: same); `ai_usage`
(`month`, `provider`, `model`, `scope`, `grant_id`, `updated_at`); new `redaction_log` (`target` is a ref, the
rest ids and enums), `redaction_purge`, `redaction_foreign_scrub` (random ids of search-log rows), `scope_key` (public recipients only), `key_holder` (ops 0040, D419: holder id, kind, public age recipient, the channel's public `auth_key`, times), `sealed_enroll_challenge` (ops 0041, D425: the same public data, the challenge as signed, the SHA-256 of a random nonce, times).

### 3.3 The single exemption

`redaction_apply` in section 3.1 is the one transition (owner: schema). Every `<table>_no_update`
trigger of `source`, `source_segment`, `source_attachment`, `source_auth`, `rule_version`, `decision`,
`entity_version`, `review` is replaced by `<table>_redaction_only`, and `link_end_once` by
`link_update_guard`. Each aborts with `append-only` unless **all** of the following hold for the row:

1. every frame column is unchanged (`NEW.c IS OLD.c`);
2. an **unsealed** tombstone (`redaction_open`) covers the row with a target kind that is allowed to
   change it (table in section 2);
3. every content column of that target kind equals its redacted value of `OLD`, and every content
   column of other target kinds is unchanged.

`link_update_guard` allows the existing end-once transition (only `valid_to` from `NULL` to a value,
also on a redacted link) **or** the redaction of `reason`/`evidence` under an open `link/<id>`
tombstone, nothing else. All `*_no_delete` triggers stay untouched; `DELETE` is allowed only on
derived tables.

**Why "same transaction" holds.** A trigger cannot see transaction boundaries, so the binding is
structural: the tombstone is unsealed only during its own `INSERT` statement, because the apply
trigger seals it as its last step. No later statement, in this or any other transaction, ever sees
an open tombstone, so after the statement every update aborts again. Sealing early (a stray
`INSERT INTO redaction_seal`) only closes the window; a seal for a missing tombstone fails the
foreign key. The TypeScript caller adds the purge and the search-log scrub inside the same
`db.transaction`; if anything fails, the tombstone and all content changes roll back together.

### 3.4 Writes to redacted targets

The `*_not_redacted` guards raise `redacted`, HTTP `409 redacted`, for: a `rule_version` of a redacted
rule; a new `proposed` or `confirmed` version citing a redacted source or superseding a redacted rule;
a `decision` on a redacted rule; an `entity_version` of a redacted entity, or one that moves or creates
an entity under a redacted parent; a `review` of a redacted entity or link; a `link_propose` that repeats
the ends and type of a redacted link; a `link` with a redacted end, attachments of a redacted source included; a `source`, `source_segment`, `source_attachment` or
`source_auth` of a redacted source.

What stays possible on a rule that only lost its source: reject, revoke, retract and supersede (the
versions `rejected` and `superseded`), so a person can still get rid of it; `confirmed` is refused
because the evidence is gone. A `decision` on it stays allowed for the same reason.

**`rule_version_transition` does not change.** Its `source-immutable` clause compares a new version
with version 1 *as stored*. The apply trigger rewrites `quote`, `source_link` of **all** versions of the
rule alike, and every writer of a later version copies them from its base row (`decide.ts` `base.quote`;
`retract.ts`, `adopt.ts` `SELECT … quote`), so old and new agree. Measured: a revoke after a source
redaction passes it unchanged. The redaction refusal is a trigger of its own, `rule_version_not_redacted`.
SQLite does not promise an order between the two; both abort, and `src/domain/**` and `src/decision/**`
check for a tombstone before writing, so the API always answers `409 redacted`.

**Mappings.** `SqliteError` with message `redacted` becomes `ApiError(409, "redacted")` in
`toErrorResponse`, and `ErrorCode` gains the code. `propose()` checks for a tombstone on the source
**before** the quote check (a redacted excerpt would otherwise give a misleading `422 quote-not-found`).
`storeSource` checks for a tombstone first and returns `{ok: false, conflict: "redacted"}`, so
`POST /v1/sources` answers the generic `409 source-conflict` (D66: a conflict reveals nothing) and only
the process log names the reason. Outside the approval channel a redacted *rejected* rule stays `404`
(invariant 8 wins). `src/graph/errors.ts` adds a `remedy` for `redacted` on MCP.

A redacted entity that is not archived can never be archived, so `has-children` in
`entity_version_rules` ignores redacted children; otherwise its parent could never be archived either.
`POST /v1/entities/:id/archive` and a revert of a pending create follow it: the `has-children` check of
`src/structure/review.ts` does not count a redacted descendant, but it does count a live one at any depth, also below
a redacted child, because nothing else would hold that one back. `cascade` archives everything else below
the entity, also below a redacted child, and leaves the redacted child as it is. A redacted entity itself
answers `409 redacted` before any of this, with or without `cascade`, and nothing below it changes.

### 3.5 Property tests (`test/db/redaction-triggers.test.ts`, fast-check 4.10.2)

- **P1** For any committed state and any `UPDATE` on any append-only table, with arbitrary column
  subsets and values (including the redacted values themselves), the statement aborts with
  `append-only`. The only exception is the end-once of a link.
- **P2** After `INSERT INTO redaction` for a random existing target, every covered row equals
  `redact(OLD)` column by column, every uncovered row of every table is byte-identical to the
  snapshot before, and every table has the same row count.
- **P3** `DELETE`, `INSERT OR REPLACE` and `UPSERT` on append-only tables abort, also while a
  redaction is applied (with `recursive_triggers = ON`).
- **P4** A second tombstone for the same target fails (`redaction_once`); a seal without tombstone
  fails; `redaction_open` is empty after every committed statement; `rule/<id>@1` and
  `source/manual:…` are refused; `source/mail:<a@b>` is accepted.
- **P5** Every insert listed in 3.4 aborts with `redacted` once its target has a tombstone.
- **P6** The classification test of 3.2 (no unclassified table, no unclassified column, end state
  equals the generator).
- **P7** After a source redaction, a reject of a proposed rule and a revoke, retract or supersede of a
  confirmed rule citing it pass the unchanged `rule_version_transition`; a confirm aborts with
  `redacted`. An entity whose only open child is redacted can be archived.

### 3.6 Extending the registry from a later migration

A later migration that adds or changes a table with content does the following; the classification
test fails until all of it is done.

1. Add the table or column to `REDACTION_COLUMNS` (every column, frame columns too).
2. Run `test/db/redaction-schema.test.ts`: it prints the expected trigger texts.
3. In its own migration, **after** the tables exist and **after** any backfill (the insert guard would
   stop a backfill of a redacted source):

   ```sql
   DROP TRIGGER redaction_apply;
   CREATE TRIGGER redaction_apply AFTER INSERT ON redaction BEGIN … END;      -- printed literal
   CREATE TRIGGER <t>_redaction_only BEFORE UPDATE ON <t> WHEN NOT (…) BEGIN SELECT RAISE(ABORT, 'append-only'); END;
   CREATE TRIGGER <t>_no_delete BEFORE DELETE ON <t> BEGIN SELECT RAISE(ABORT, 'append-only'); END;
   CREATE TRIGGER <t>_not_redacted BEFORE INSERT ON <t> WHEN EXISTS (…) BEGIN SELECT RAISE(ABORT, 'redacted'); END;
   ```

   A changed table gets `DROP TRIGGER <t>_redaction_only` plus the new literal. No `<t>_no_update`.
4. `0006-redaction.ts` is never edited after it merged. A file at version 6 still migrates through
   it and then through the later migration; the replay of section 7 runs only after `migrate`, so an
   old tombstone never meets an old trigger, and rows the new migration copies from redacted rows
   already hold the redacted values.

Measured 2026-11-06: the `DROP`/`CREATE` of `redaction_apply` with a new `UPDATE` line works on a
filled file, and the guards of a new table stop direct updates and inserts.

**What joins at integration:**

| Migration | Adds | Registry and triggers it must add |
|---|---|---|
| `0007` structure adoption (working tree of `feat/structure-adoption`, applies on top of this 0006, measured) | `structure_classification`, `structure_adoption`: ids and enums only, group 2. `move_request`: `reason`, `decision_reason` are content | `move_request` with `covers.entity` on `entity_id`, both columns `MARK`, `otherUpdate` = today's `move_request_decide_once` condition; `move_request_update_guard` replaces that trigger; `move_request_not_redacted`; new `redaction_apply` literal |
| `0008` feeders | Content tables `source_version`, `source_version_segment`, `source_version_attachment`, `source_participant`, `source_lane`, all under `covers.source` (their columns are defined by that migration); rebuild of `source` for the kind `chat` | One registry entry per table; `<t>_redaction_only`, `<t>_no_delete`, `<t>_not_redacted` after the backfill; new `redaction_apply` literal; `source_redaction_only` again if `source` gets a new column |
| `0009` agent UX | `rule_version.expires_on`: frame | The column in the registry; `DROP TRIGGER rule_version_redaction_only` and the new literal. `ALTER TABLE … ADD COLUMN` does not reach the guard's text (measured) |
| `0031` heading path (D402) | `heading_path` on `source_segment` and `source_version_segment`, content | `NULLIFY` in both registry entries (token `name`, preview „Überschriften“, `jsonArray`); both `<t>_redaction_only` and `redaction_apply` read from `sqlite_master` and extended by `replaceOnce`; `current_source_segment` with the column |
| `0049` move request to a redacted parent (section 2) | No column | `otherUpdate` of `move_request` also requires `NEW.status IS 'declined'` once `to_parent` is redacted; `DROP TRIGGER move_request_update_guard` and the new literal |
| `0050` move request on a redacted entity (section 2) | No column | `otherUpdate` of `move_request` also requires that no redaction names `entity_id`, so no decision passes; `DROP TRIGGER move_request_update_guard` and the new literal |

**The rebuild of `source` needs more than re-creating the triggers on `source`** (measured on this
0006): `ALTER TABLE source_new RENAME TO source` fails with `error in trigger link_endpoints: no such
table: main.source`, because SQLite parses every trigger that **names** `source` in its body. So the
migration must drop and re-create those too, today `link_endpoints`, `source_auth_mail_only` and
`redaction_apply`, next to the three on `source` itself (`source_no_delete`, `source_redaction_only`,
`source_not_redacted`). And `DROP TABLE source` under `foreign_keys = ON` fails with its child rows
(`source_segment` and the others), also with `defer_foreign_keys = ON`; it needs `foreign_keys = OFF`,
which is a no-op inside a transaction, so `migrate()` needs a mode for that (the `PRAGMA` before
`BEGIN`, `foreign_key_check` before `COMMIT`). With both, the guards work after the rebuild (measured).

**Every column with `removedBy` also names its token class** in the registry: `name` (a telling name, tokens from 3
characters), `text` (running text and links, from 4), `none` (a hash, or fixed header text no one searches). All but `none` also name how the
preview page shows them (`show`). The tokens of the search-log scrub (section 4.4), the rows the preview counts and the lines it shows
are derived from the registry, so a new table needs no second list; `test/db/redaction-schema.test.ts` fails on a column
without a class, and `test/redaction/redact.test.ts` fails until `seedColumnWords` of `test/support/canary.ts` holds a word of
its own for it.

**Derived indexes** of other slices need one `DERIVED_PURGES` entry and no trigger (section 4.2).

## 4. Purge, secure delete and VACUUM

### 4.1 Always on

`src/db/connection.ts` exports `applyStoragePragmas(db)`: `secure_delete = ON` (freed cells and pages
are overwritten with zeros) and `temp_store = MEMORY`. `temp_store` matters because large sorts
otherwise write to the OS temp directory, which may lie outside the encrypted volume. Both are per
connection, not stored in the file. Every handle uses it: `openConnection` (scope and ops), and the
three read-only constructors `openUntrusted` in `src/backup/inspect.ts`, `readOpsFacts` in
`src/backup/restore.ts`, and `src/backup/snapshot-worker.ts` (read-only handles accept both pragmas,
measured). A test asserts that `new Database(` occurs only in those four files.

**FTS5.** Measured on 2026-11-06 with a canary in a deleted row of a merged index:

| State | Canary in the file bytes |
|---|---|
| neither | yes |
| `secure_delete` only | yes (stale tokens in FTS5 segments) |
| FTS5 option only | yes (freed cells not zeroed) |
| both, set before the delete | **no** |
| both, option set after the delete, then `VACUUM` without `optimize` | yes |
| both, option set after the delete, then `optimize` | **no** |

So migration 0006 sets the option **and** merges (`optimize`) on `rule_fts`, `rejected_fts`, `lex_word`,
`lex_stem`, `lex_tri` and `entity_fts`; the option persists in `<t>_config`. `LexicalIndex` needs no
change: `LEXICAL_SCHEMA` is `IF NOT EXISTS` and `rebuild` only deletes rows, so the tables are never
recreated. After the migration commits, the runner executes once `compact(db)` =
`wal_checkpoint(TRUNCATE)`, `VACUUM`, `wal_checkpoint(TRUNCATE)` (exported by `connection.ts`, flag
`afterCommit: "vacuum"`). A crash between commit and `compact` needs no record: nothing was redacted
yet, and every redaction compacts anyway. `SQLITE_BUSY` from `compact` here is a log line, not a failed
open.

Full `VACUUM` rather than incremental: incremental vacuum needs `auto_vacuum = INCREMENTAL` from
file creation and only returns trailing free pages; it adds nothing to confidentiality on top of
`secure_delete`. Full `VACUUM` rewrites the file from live content only, which removes residue from
any earlier pragma state, at O(file size) on files of a few tens of MB.

**Deviation from section 4 of the architecture** ("no manual checkpoints, no VACUUM"): D112.

### 4.2 `DERIVED_PURGES`: one list for every derived index

```ts
// src/redaction/derived.ts (owner of the list: src/redaction/**; the owner of an index adds its entry)
export interface PurgeContext { lexical: LexicalOptions }
export interface RuleRow { id: string; seq: number }

export interface DerivedPurge {
  readonly name: string;
  /** Tables of the scope file this entry keeps clean; the classification test reads them. */
  readonly tables: readonly string[];
  /** A whole rule was redacted. Returns the rows removed. */
  readonly purgeRule?: (db: Db, rule: RuleRow, ctx: PurgeContext) => number;
  /** A source was redacted; `citing` are the rules whose quote just went. Returns the rows changed. */
  readonly purgeSource?: (db: Db, source: { id: string; citing: readonly RuleRow[] }, ctx: PurgeContext) => number;
  /** An entity was redacted. Returns the rows removed. */
  readonly purgeEntity?: (db: Db, entity: { id: string; seq: number }, ctx: PurgeContext) => number;
}

export const DERIVED_PURGES: readonly DerivedPurge[] = [
  { name: "vectors", tables: VECTOR_TABLES,                                                 // from vector-store.ts (AT6)
    purgeRule: (db, rule) => deleteRuleVectors(db, rule.id) },                              // it also calls invalidateVectors
  { name: "rule-index", tables: ["rule_fts", ...LEXICAL_TABLES, "lex_meta", "lex_word_vocab", "lex_stem_vocab"],
    purgeRule: removeRuleFromIndex, purgeSource: reindexCitingRules },                      // reindexRule, LexicalIndex.remove
  { name: "rejected-index", tables: ["rejected_fts"],                                       // the rejected rules among `citing`
    purgeRule: removeRejected, purgeSource: requoteRejected },
  { name: "entity-index", tables: ["entity_fts"], purgeEntity: removeEntityFts },           // src/graph/fts.ts (AT5)
  { name: "source-reading", tables: ["source_reading"], purgeSource: deleteTheRows },       // every version of the source
  { name: "passage-index", tables: PASSAGE_INDEX_TABLES, purgeSource: purgeSourcePassages }, // D403
  { name: "proposal-hold", tables: ["proposal_wait", "proposal_key"],                      // the wait and the quote hash
    purgeRule: removeProposalHold, purgeSource: removeSourceHold },
  { name: "statement-keys", tables: ["statement_key", "statement_key_mark"],               // scope 0075, P-10703
    purgeRule: deleteTheRuleRows, purgeSource: deleteTheRowsOfItsVersions },               // a source empties `details`
];
```

- **Vectors are the first entry.** Quote, speaker and source link are never embedded
  (`src/search/semantic/text.ts`), so `vectors` has no `purgeSource`; a source, entity or link target
  leaves `vec_rule` untouched. `deleteRuleVectors` removes the rows of every version; the scope file's
  `VACUUM` covers the freed pages. `vector-store.ts` exports `VECTOR_TABLES`, because AT6 lets only it
  name `vec_rule`.
- **A later index** (a further search stage) adds one entry and nothing else. Its table is then
  classified, because the test reads `tables`. A table that is neither in the registry, nor in group
  2, nor in `search_log`, nor in an entry fails the test.
- `reindexCitingRules` calls `reindexRule(db, id, ctx.lexical)` for each citing rule that is not
  rejected. `ftsRow` maps `REDACTED_TEXT` to `''`, so the rule stays searchable on its statement.
- `reindexRule` and `indexableDocs` in `src/db/fts.ts` treat a redacted rule like a rejected one: no
  rows. `LexicalIndex.open` therefore never brings one back on a rebuild.
- `src/db/fts.ts` exports `dropLexicalIndex(db)`; the purge calls it, so the vocabulary cache of the
  connection holds no removed term.
- `source-reading` keeps `source_reading` clean, the normalized forms of a source a quote probe reads
  (`value` is the source text in another form). Its `purgeSource` deletes the rows of every version;
  `ensureReadings` writes nothing for a source with a tombstone, so they do not come back.
- `src/graph/fts.ts` gains `removeEntityFts(db, seq)`, so AT5 stays as it is. `rejected_fts` writes move
  to `requoteRejected` and `removeRejected` next to `decide.ts` (AT3 extended).

### 4.3 The background indexer never re-embeds a redacted rule

Checked against today's code. `writeVectors` already discards an embedding that was in flight while
the text changed (`textSha256` no longer matches), so an in-flight batch cannot bring an old text
back. **But today's queries would embed the marker again:** a redacted rule keeps its status,
`currentWithStored` filters only `c.status <> 'rejected'`, the deleted vector counts as missing, and
the next pass writes a vector of `[redacted, see tombstone]`. Such a rule would then appear in
`nearest()`. What is needed, all in `vector-store.ts`:

1. A shared fragment `NOT_REDACTED = "NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'rule/' || r.id)"`
   in `CURRENT` (used by `writeVectors`), `currentWithStored` (used by `missingVectors`, `indexStats`,
   `rebuild`), `matrixOf` and `searchable`. `writeVectors` then discards any row of a redacted rule
   because `live` is undefined.
2. Tests: after a redaction `missingVectors` (also with `force`) and `nearest` do not name the rule; a
   row with the marker's own hash is discarded; a batch held back over the redaction is discarded and
   writes nothing; `indexStats.total` drops by one.

The vector store runs only on migrated files, so the `redaction` table exists there. A pass that read
the old text before the redaction keeps it in memory until the batch ends and sends it to the
**local** model (stage b runs only with `local` allowed); nothing is stored.

### 4.4 Per redaction

**Before anything else, under the backup lock:** `.backup-*`, `.verify-*`, `.probe-*`, `.standing-*` (the copy of a standing dry run, whose runs the redaction stops in every scope, D499) and `.eval-*` (the copies of the
nightly quality run, which takes the same lock) in the data dir are removed. A killed run, verify, probe or eval run
leaves a whole plaintext scope file there, and the steps below would not reach it. The
service removes them at its start too, before the first file is opened. A folder that cannot be removed is logged
(`work-leftover-remove-failed`, code only), holds no redaction back and keeps `purge_state = 'pending'`, because plaintext
still lies there: the retry of `src/main.ts` removes it under the backup lock before it may set `purged`, and an
open of a scope does not set `purged` while such a folder lies there. While a job holds the lock the retry waits for the next minute.

`src/redaction/purge.ts`, inside the transaction of the tombstones:

1. Every `DERIVED_PURGES` hook for each target (section 2 says which kinds).
2. `INSERT INTO <t>(<t>) VALUES('optimize')` on every touched FTS5 table.
3. Search-log scrub, for **every** target kind: `terms`, `variants`, `stages` become `'[]'` in every row whose
   `refs` names a target (`json_each(refs)`, value equal to the target or starting with `<target>@`), and in
   every row whose terms or variants contain a normalised token (`src/graph/normalize.ts`) of the removed
   content, as the token class of its column says (section 3.6): name, alias, title, sender, address, speaker, relations and keywords from
   3 characters, statement, quote, excerpt, segment text, attachment text, filename and external id, links, reason and evidence from 4 characters. So a search
   that found nothing still loses a term that only stood in removed text. Other rows that happen to share
   such a word lose their terms too: confidentiality before statistics (maintainer decision, 2026-11-06). `input_sha256`,
   `refs`, `feedback` stay (hashes and refs only). `'[]'` satisfies the `search` CHECK. The `stages` column
   holds stage states and counts today; it is cleared with the others so a later stage cannot widen it unseen.
4. `dropLexicalIndex(db)`.

**After commit:**

1. Archives of the scope in `backup.export_directory`: every `<scope>/<scope>-export-*.tar.gz` file, plaintext
   (`.tar.gz`) or encrypted (`.tar.gz.age`), with its `.sha256`, is deleted (the contract's "ältere Exporte"; this replaces "never
   deletes old archives" of architecture 11.2 for this one case, D118). The next `backup nightly` writes
   the new one from the restored backup with the tombstones replayed. A failed delete keeps
   `purge_state = 'pending'`. So does a `<scope>` folder that is a link, belongs to someone else, or stops being the folder
   it was at the start of the deletion (`dev` and `ino` by `lstat`, asked before every delete): a shared export directory
   lets others place that name, and an archive name deleted through it would hit a foreign file. So does a
   missing `backup.export_directory`, and with `GROUNDNOTE_REQUIRE_MOUNTED_DIRS=1` one without a mount of its own: a volume that
   is away holds its archives, they are back with it, and the purge must not say `purged` before they went. A missing `<scope>`
   folder under a root that is there is nothing to do. A name with the prefix and another ending (a renamed copy such as
   `.tar.gz.bak` or `.tar`) is not deleted, because it could be anything, also a live file through a swapped folder, but it can
   hold the content: the archives beside it go, the purge stays `pending`, and `doctor` `redaction-purge` counts it with the
   remedy to check it by hand and delete it. A retry, or an open, keeps only an archive stamped in a later second than the newest tombstone
   (`src/domain/archive-name.ts`, the format of its writer and the parser in one place): that is the clean new archive,
   written while the purge stayed open for another reason. In doubt it goes: the same second, a name that cannot be read.
2. `compact(db)`. If a checkpoint reports `busy`, retry five times with 200 ms back-off, then record
   `purge_state = 'pending'`; `src/main.ts` retries every minute (an unref'd timer, stopped on shutdown).
   Otherwise `purge_state = 'purged'`. The retry stops before its `VACUUM` when the first checkpoint is busy, and repeats no
   `VACUUM` for the tombstones its connection already compacted clean, so a purge that stays open for days, because a volume
   is away or a stray waits, does not rewrite the file every minute. After a restart it compacts once more.

**Search terms in other scopes.** A search over `acme` and `beta` writes its terms into both files, a tombstone
in `acme` commits in one. **After the answer has left**, every other created scope gets the token scrub of step 3 on its own
`search_log`, in its own transaction, followed by `compact` when a row changed: by token, and the twins of the rows its
own scope cleared, because one search writes one row with one id into each file. Never by ref, because a ref there
names that scope's own target. No count of it goes into the preview, the answer or the log, and no time either: a scrub
that found a row takes measurably longer, and in the request it would tell a person with rights on `acme` that `beta` held
a term. So `POST /v1/redactions` hands the backup lock it holds over to a detached follow-up, the clearing runs when
the response has closed, and the follow-up run of 7.1 starts after it, so the new copy is clean; with `litestream` the
clearing runs alone under that lock. A response that closed before the route looked goes on in the next turn, and one that
does not close within 30 s goes on all the same: a client that left at once, one that reads nothing or a response queued
behind a pipelined request never holds the lock, and with it every backup and every later redaction (`409 backup-running`). A scope that is locked or fails is named in the process log,
`redaction-foreign-scrub-failed` `{scope, code}`, with code `busy` when a reader kept the compaction back (level `warn` with
`litestream`, where a reader is the normal case, `error` otherwise), and the redaction still answers `200`; section 2 names the rest.

*What survives a crash, a replay and a lock.* The ids of the rows the scope is about to clear are read **before the commit**
and written to `redaction_foreign_scrub`, one row per other created scope, in the one transaction with the journal.
The replay of `src/redaction/replay.ts` does the same before its own commit. An id is a random UUID without content. A row
goes only after its scrub and a compaction that got through, with one exception: an id that the direct run has just
written and finds no row for goes without a compaction, because nothing changed in that file; so a search over one scope
costs the others no `VACUUM`. Anything left is worked off at the next open of that scope and by the retry of `src/main.ts`,
under the backup lock; both always compact, because an earlier pass may have cleared the row and stayed busy. With
`litestream` the id goes once the row is cleared, or it would `VACUUM` every minute for good. `doctor` `redaction-purge` warns when one
is older than an hour. **Tokens are never stored:** they exist only while the content does, and keeping them in `ops.sqlite` would put
removed content into a file classified as holding none. So a replay clears twins only, and writes
`redaction-foreign-scrub-skipped` `{scope, count}` for the rest.

**A failure after the commit is no failed request.** The tombstones stand, so a `VACUUM` on a full disk or
an unwritable purge state answers `200` with `purge: "pending"` and still starts the follow-up run (7.1); the process
log has one line `redaction-purge-failed` `{scope, code}`. The retry of `src/main.ts` takes `journaled` as well as
`pending`: an entry stays `journaled` when even its state could not be written. A compaction that fails while a
file is opened leaves the purge `pending` too and locks nothing. The busy family counts as busy, with its extended codes
(`SQLITE_BUSY_SNAPSHOT`).

Backup, probe and verify cannot overlap a redaction, because `POST /v1/redactions` takes the same
in-process lock (`409 backup-running`, section 5.5). So no snapshot taken before the tombstone can
turn into a new copy after it, and no snapshot worker holds the checkpoint back.

**Process log.** One line `redaction` per request: `{grant, channel, scope, tombstones: "<id>,<id>", kinds:
"rule:<n>,source:<n>,entity:<n>,link:<n>", category, purge}` (a log field is a scalar). Never a ref (a mail id can hold an address), never a text. A scan of the
process log of the whole test run for the canary is part of the required proof.

### 4.5 Litestream

Litestream holds a read transaction to control checkpoints, so `TRUNCATE` stays `busy` while it runs,
and it keeps copies of the pages in its local metadata and in the replica. With `backup.kind =
litestream` a redaction completes logically (tombstone, content, indexes), tries `TRUNCATE` once, stops
there while the checkpoint is busy, with `secure_delete` having zeroed the freed pages, and answers `purge: "litestream"`; the physical purge of the live WAL happens at
Litestream's next checkpoint, and the replica keeps the old pages until its retention ends.

**Reseed (decision 7, the replica's history is discarded):**

1. Stop Litestream.
2. Delete the scope's prefix in the bucket (`<prefix>/scopes/<scope>.sqlite/`) and the local metadata
   directory `.<scope>.sqlite-litestream`.
3. `groundnote backup reseeded --scope <s>` → `POST /ops/backup/reseeded {scope}`: the service runs
   `compact(db)`; `busy` means Litestream still reads (`409 litestream-running`); otherwise every
   `litestream` state of the scope becomes `purged`. This records the operator's statement about the
   bucket, which Groundnote cannot verify.
4. Start Litestream: a new snapshot without history.

This is one more reason why `copy` is the default for scopes with personal data.

**No proof of origin in a replica (residual risk).** Litestream pages carry no `.mac` (section 8): whoever
may write to the bucket can place an old or an authored state, and only the schema check and the journal
comparison of section 7 stand against it. Write access to the bucket stays the documented precondition;
it is one more reason for a bucket-scoped key (`docs/security/threat-model.md`, A3).

## 5. Approval channel flow

### 5.1 The right `redact`

`redact` is a separate grant right, for persons only, and neither implies nor is implied by `decide`.

| Place | Change |
|---|---|
| `src/db/ops-store.ts` | `RIGHTS = ["read", "propose", "decide", "redact"]`, the canonical order |
| `src/auth/scope-check.ts` | `Operation` gains `preview_redaction` and `redact`, `OPERATION_RIGHT` maps both to `redact`; `CHANNEL_MAX_RIGHTS.approval = ["read", "decide", "redact"]`; `mcp` and `api` unchanged |
| `src/ops/app.ts`, `src/ops/schemas.ts` | `CreateGrant` (person) and `GrantOut.rights` accept `redact`. `ServiceRights` stays `z.array(z.enum(["read", "propose"]))`, so **a service grant with `redact` is `400 validation-failed`**, the same answer as `decide` for a service (architecture 11) |
| `ops.sqlite` | The `grant` table has an inline CHECK for `decide` only. **No table rebuild:** `rights` has no list of allowed values, and `grant_disable_only` already forbids changing `rights` afterwards, so a `BEFORE INSERT` trigger closes the gap: `grant_redact_person_only`, `RAISE(ABORT, 'redact-person-only')` (section 7). Existing rows stay valid |
| `src/ops/cli-help.ts`, `docs/cli.md` §5 | name the right in `grants add` (slice R7) |

A person with `redact` sees the target's content on the preview page, also without `read` on the scope;
the operator grants it knowingly. `GET /v1/export/:scope` stays with `decide`.

### 5.2 Routes

| Route | Channel, right | Does |
|---|---|---|
| `GET /approval/redact?scope=<s>` | approval, person, `redact` on the scope | Entry page: a field for the ref, submitted by `GET` (CSP allows no script). Needed because a misrouted source has no rule that could link to it (P9) |
| `GET /approval/redact?scope=<s>&target=<ref>` | same | Preview page: what the target contains (so the person sees what goes), counts per table, index rows, log rows and archives, dependents with checkboxes, backup exposure, category radio buttons, "request key rotation" checkbox, a text field to type `<ref>` again, hidden `preview` and `csrf`. One `search_log` row `preview_redaction` |
| `GET /v1/redactions/preview?scope=<s>&target=<ref>` | same | The same preview as JSON (counts and refs only, no content) |
| `POST /v1/redactions` | same; form or JSON | Executes; a form post answers `303` to `/approval/redactions/<tombstone-id>` |
| `GET /approval/redactions/<id>` | same, scope from the id | Result: tombstones, who, counts, purge state, backup exposure, rotation state |

`scope` is required on every preview route, because a source ref carries no scope and the **same**
source id can exist in two scopes. A rule, entity or link ref whose own scope differs is
`400 validation-failed`. A target missing in that scope is `404 not-found`.

`src/http/app.ts`: `channelOf` returns `approval` for `/^\/v1\/redactions(\/preview)?$/`, and the
`decisions_per_minute` limiter applies to it, and to the two pages `/approval/redact` and `/approval/redactions/<id>`, which read whole targets. `wantsApprovalHtml` includes the form `POST`.

Links (only for a grant with `redact` on the scope) sit on the rule page (rule, its source), on the
entity and link views of "Structure changes", on the `secret_finding` rows of the exceptions page (the
source, D78), and per scope on the overview (the entry page). A service identity on these routes is
`403 channel-not-allowed` (channel table, step 1); a missing `redact` right is `403
channel-not-allowed`; a foreign scope `403 scope-not-allowed`.

**A source in the wrong scope (P9).** A person opens the entry page of the wrong scope, enters
`source/mail:<…>`, sees what goes and which rules cite it, picks `capture-error` (label below; it
covers a wrong scope) and confirms. The four categories stay as the contract has them. Afterwards a
re-delivery of that source into the **wrong** scope is `409 source-conflict`, also when no row of it
existed yet (replay into an older file); a delivery into the **right** scope is untouched, because a
tombstone lives in one scope file.

### 5.3 Texts on the page (German, fixed)

Identifiers, routes and this document stay `redaction`; the page says "Endgültig löschen". All
strings below live in `src/approval/redaction-views.ts`.

| Place | Text |
|---|---|
| Link on rule, entity, link, exceptions and overview pages | „Endgültig löschen“ |
| Page title, heading of the entry page | „Endgültig löschen“ |
| Entry page, intro | „Ein endgültig gelöschter Inhalt lässt sich nicht wiederherstellen. Die Zeile bleibt mit einem Grabstein stehen.“ |
| Entry page, field | „Verweis auf den Gegenstand“, help „Regel, Quelle, Entität oder Link, zum Beispiel `rule/<id>`, `source/mail:<…>`, `entity/<id>`, `link/<id>`“ |
| Entry page, button | „Vorschau anzeigen“ |
| Preview, heading | „Endgültig löschen: Vorschau“ |
| Preview, sections | „Das wird entfernt“, „Das bleibt“ (Text: „Kennung, Art, Zeitpunkt und der Grabstein bleiben stehen.“), „Weitere betroffene Gegenstände“ |
| Dependents, merged entities | „Diese Entitäten wurden mit dem Gegenstand zusammengeführt. Wählen Sie sie ab, bleibt ihr Name lesbar.“ |
| Dependents, not preselected | „Diese Regel stützt sich auf die Quelle. Ihre Aussage bleibt, wenn Sie sie nicht auswählen; das Zitat wird in jedem Fall entfernt.“ |
| Category legend | „Grund“ |
| Category `erasure-request` | „Löschanspruch“ |
| Category `confidential` | „Vertraulich“ |
| Category `capture-error` | „Fehlerfassung, auch falscher Bereich“ |
| Category `other` | „Sonstiges“ |
| Hint under the categories | „Kein Freitext: Ein Grund könnte den gelöschten Inhalt wiederholen.“ |
| Backup exposure | „Alte Sicherungen enthalten den Inhalt weiter: ältester Stand {oldest_state}, lesbar bis {readable_until}. Früher geht es nur, wenn der Betreiber den Schlüssel rotiert und den alten vernichtet.“ |
| Rotation checkbox | „Rotation des Bereichsschlüssels anfordern (nach einem Löschanspruch empfohlen)“ |
| Confirmation field | „Zur Bestätigung den Verweis noch einmal eingeben“ |
| Button | „Endgültig löschen“ |
| Cancel | „Abbrechen“ |
| Result, heading | „Endgültig gelöscht“ |
| Purge `purged` | „Inhalt und Indizes sind entfernt, die Datei ist bereinigt.“ |
| Purge `pending` | „Inhalt und Indizes sind entfernt, die Bereinigung der Datei läuft noch.“ |
| Purge `litestream` | „Inhalt und Indizes sind entfernt. Die Litestream-Replik muss der Betreiber neu anlegen.“ |
| Rotation `requested` | „Schlüsselrotation ist beim Betreiber angefordert.“ |
| Backup `started` | „Eine neue Sicherung ohne diesen Inhalt wird gerade erstellt. Das Ergebnis steht unten und in `groundnote doctor`.“ |
| Backup `litestream` | „Die Litestream-Replik muss der Betreiber neu anlegen.“ |
| Backup state on the result page, done | „Neue Sicherung erstellt: {last_backup_at}.“ |
| Backup state on the result page, open | „Noch keine neue Sicherung seit dieser Löschung. Bitte den Betreiber informieren, wenn das so bleibt.“ |
| Error `not-found` | „Diesen Gegenstand gibt es in diesem Bereich nicht.“ |
| Error `already-redacted` | „Dieser Gegenstand ist bereits endgültig gelöscht.“ |
| Error `preview-expired` | „Die Vorschau gilt 15 Minuten und ist abgelaufen. Bitte neu öffnen.“ |
| Error `preview-outdated` | „Der Gegenstand hat sich seit der Vorschau geändert. Bitte neu öffnen.“ |
| Error `preview-invalid` | „Diese Vorschau gehört nicht zu Ihrer Anmeldung. Bitte neu öffnen.“ |
| Error `confirmation-mismatch` | „Der eingegebene Verweis stimmt nicht mit dem Gegenstand überein.“ |
| Error `category-unknown` | „Bitte einen der vier Gründe wählen.“ |
| Error `backup-running` | „Gerade läuft eine Sicherung. Bitte in einigen Minuten erneut versuchen.“ |

### 5.4 Preview token and schemas

**Preview token** (stateless, like the CSRF token): `base64url(payload) + "." +
base64url(HMAC-SHA256(GROUNDNOTE_SESSION_SECRET, "redaction-preview\0" + payload))`, payload
`{v: 1, scope, primary, offered: [ref], stamp: {<ref>: {rows, max_version, max_decision}},
identity, exp}` with `exp` = now + 15 minutes. The stamp is counts and version numbers only;
append-only means any change shows up there. Compared in constant time.

```ts
// src/domain/schemas.ts (owner: domain; read shapes, so MCP stays out of src/redaction/**, AT1)
export const RedactionCategory = z.enum(["erasure-request", "confidential", "capture-error", "other"]);
export const Redacted = z.object({
  ref: Ref,
  redacted: z.object({ at: Instant, category: RedactionCategory }).strict(),
}).strict();                                          // every read path outside approval

// src/redaction/schemas.ts (owner: src/redaction/**)
export const RedactionTarget = z.union([RuleRef, SourceRefNotManual, EntityRef, LinkRef]); // refs without @version
export const RedactionCounts = z.record(z.string(), z.number().int().nonnegative());
//   keys: source, source_segment, source_attachment, source_auth, rule_version, decision, entity_version,
//   link, review, index_rows, log_rows, exports
export const OldBackups = z.object({
  oldest_state: Day, readable_until: Day, key_id: z.string().nullable(),
}).strict();
export const RedactionPreview = z.object({
  preview: z.string(), scope: ScopeName, target: RedactionTarget,
  affected: RedactionCounts,
  dependents: z.array(z.object({ ref: RedactionTarget, kind: z.enum(["entity", "link", "rule"]), preselected: z.boolean() }).strict()),
  dependents_truncated: z.number().int().nonnegative(),
  old_backups: OldBackups,
}).strict();
export const RedactionRequest = z.object({
  preview: z.string().min(1).max(32_768),
  targets: z.array(RedactionTarget).min(1).max(50),   // ⊆ {primary} ∪ offered, must contain primary
  category: RedactionCategory,
  confirm: RedactionTarget,                           // must equal primary
  rotate_key: z.boolean().default(false),
}).strict();
export const RedactionResult = z.object({
  tombstones: z.array(z.object({ id: z.string(), target: RedactionTarget }).strict()),
  removed: RedactionCounts,
  purge: z.enum(["purged", "pending", "litestream"]),
  old_backups: OldBackups,
  rotation: z.enum(["requested", "not-requested"]),
  backup: z.enum(["started", "litestream"]),  // section 7.1; the outcome is in doctor, not here
}).strict();
```

`old_backups`: `oldest_state` = today in the instance zone − `backup.retention_days`, `readable_until`
= the day the newest state containing the content expires (the tombstone day + retention), `key_id` =
the scope's current key (`null` without one, and when it could not be read after the commit: the tombstones stand, so such a
read never turns the answer into a `500`). `rotate_key: true` records a rotation request in the
journal; rotation itself is an operator step (section 9), which the result page and `doctor` name.

### 5.5 Check order of `POST /v1/redactions`

1. Caller and channel (pipeline step 1), same origin and `csrf` for a form (`403 csrf-failed`).
2. Category present and in the enum (`400 category-unknown`), then the schema (`400 validation-failed`).
3. Token signature and identity equals caller (`409 preview-invalid`), expiry (`409 preview-expired`).
4. `confirm` equals primary (`400 confirmation-mismatch`), targets ⊆ primary ∪ offered (`400 validation-failed`).
5. Scope check of the token's scope with operation `redact` (pipeline 5.2).
6. The in-process lock of run, probe and verify (`409 backup-running`). Held through step 11, and step 12 hands it on.
7. Stamp unchanged (`409 preview-outdated`), no tombstone yet (`409 already-redacted`).
8. Journal in `ops.sqlite` (section 7).
9. Scope transaction: tombstones, purge inside (3.3, 4.4), `logAccess` with operation `redact` (refs: the tombstone ids and targets).
10. `recordWrite(scope)`.
11. Post-commit purge (4.4), journal state.
12. Hand the lock to the detached follow-up, `200 RedactionResult` or `303`; after the answer has left, the follow-up clears the other scopes (4.4), runs `backup run` (section 7.1) and releases the lock.

`ErrorCode` in `src/http/errors.ts` gains `redacted`, `category-unknown`, `preview-invalid`,
`preview-expired`, `preview-outdated`, `confirmation-mismatch`, `already-redacted`, `backup-running`,
`key-missing`, `backup-too-large`.

### 5.6 Read paths

Outside the approval channel a redacted rule, source or entity reads as `Redacted` everywhere; it is
never a search hit (it has no index rows). A redacted link keeps type and ends; reason and evidence are
omitted and `redacted` is added. Bundles count redacted entries without title or excerpt. Only the
approval channel shows who redacted. A rule that only lost its source reads normally: `quote` is
`REDACTED_TEXT`, `source` is `Redacted`, the statement stays and stays searchable. Where `quote` is a field
of the source block (`head.source`, `versions[].source`), that block keeps its frame (`kind`, `id`, the marker
as `quote`, `timestamp`, `link` = `null`) and gains `redacted: {at, category}`; `Provenance.source` and the
`source` group entry are `Redacted` itself. A place that shows a path as one line of text (`Candidate.path`,
`parent_path`, a group title, "Structure changes") holds the column's marker for a redacted node.

`src/domain/redacted.ts` (read only, no writers) holds `tombstoneOf(db, target)`,
`redactedIds(db, kind)`, `targetsSendable(db, targets)` and `windowSendable(db, ruleId, sourceId)`, the checks the
callers of every external judge hand to its port as `stillSendable` (D471, D472). Paths that read these rows and must use it:

| Module | Behaviour for a redacted row |
|---|---|
| `src/domain/rules.ts`, `src/domain/provenance.ts` | `Redacted`; never in `list_rules`, `list_proposals`, open proposals |
| `src/domain/source-read.ts` | `200 Redacted` for the feeder that stored it, the same `404` for every other caller |
| `src/search/bundle.ts`, `rows.ts`, `graph-links.ts`, `rerank/stage-c.ts` | counted in groups as `Redacted`, no text; never a candidate |
| `src/graph/read.ts`, `tree.ts`, `links.ts`, `resolve.ts` | a redacted node keeps its place in a path as `Redacted`; `resolve` cannot hit it (no `entity_fts` row) |
| `src/structure/pending.ts`, `src/approval/queries.ts`, `policy-queries.ts` | not listed as open or pending; the rule page shows the tombstone with person, time and category |
| `src/decision/rejected-similar.ts` | no row, because `rejected_fts` holds none |
| `src/security/model-output.ts` | `ref`, `redacted.at`, `redacted.category` join the server-field list |
| `src/export/export.ts` | section 8 |

## 6. Module placement and architecture tests

| Path | Owns | May import | Imported by |
|---|---|---|---|
| `src/db/redaction-columns.ts` | `REDACTION_COLUMNS`, generator, marker constants | types only | `src/db/fts.ts`, tests |
| `src/db/copy-schema.ts` | schema check of a copy (section 7) | `src/db/**` | `src/backup/inspect.ts`, `src/backup/restore.ts`, `src/redaction/replay.ts` |
| `src/domain/redacted.ts` | `tombstoneOf`, `redactedIds`, `targetsSendable`, `windowSendable` (read only; D471, D472) | db | domain, decision, graph, search, approval, structure, export, handoff, identity, knowledge, redaction, trust |
| `src/redaction/schemas.ts` | request and result shapes | domain/schemas | redaction, http, approval |
| `src/redaction/targets.ts` | resolve a target, dependents, counts, stamp (read only) | db, domain, graph (read) | redaction |
| `src/redaction/preview.ts` | sign and verify the preview token | `node:crypto`, config | redaction |
| `src/redaction/redact.ts` | **the only writer of new tombstones outside replay** (one transaction with the purge) | db, domain, search/lexical, graph/normalize | `src/http/routes/redactions.ts`, `src/approval/**` |
| `src/redaction/derived.ts` | `DERIVED_PURGES` | db/fts, vector-store, graph/fts, search/lexical | redaction |
| `src/redaction/purge.ts` | hook runner, search-log scrub, archives, `compact` and retries | redaction/derived, graph/normalize | redaction |
| `src/redaction/residue.ts` | `residue(db)`, `residueByTarget(db)`: covered rows with other values, index rows of redacted targets; `redactionFacts` for `GET /ops/status` (read only) | db, vector-store (`countRuleVectors`, AT6) | redaction, `src/ops/app.ts` |
| `src/redaction/replay.ts` | `replayIntoLive`, `replayIntoCopy` (section 7); cannot create a tombstone that is not in the journal | redaction/purge, residue, db/migrate | `src/main.ts` (open hook), `src/backup/restore.ts`, `verify.ts` |
| `src/keys/**` | key directory, `age.ts` (encrypt, decrypt, header checks), `mac.ts` (proof of origin of a copy) | `age-encryption`, node | backup, `src/http/routes/export.ts`, ops, doctor, `src/main.ts` (wiring) |

Architecture tests (`test/arch/architecture.test.ts`; the labels `AT2c` and `AT6` of the first draft were
taken by then):

- **AT1** (extended) the import closure of `src/mcp/**` contains no file of `src/redaction/**` and no
  `src/keys/**`.
- **AT2e** (new) files of `src/redaction/**` are imported only as the table above says.
- **AT3** (extended) `INSERT INTO redaction` occurs only in `src/redaction/redact.ts`,
  `src/redaction/replay.ts` and migrations; `redaction_seal` only in migrations and the generator text of
  `src/db/redaction-columns.ts`, which holds the apply trigger, and `src/export/export.ts` names it without changing it; `redaction_log`,
  `redaction_purge`, `redaction_foreign_scrub`, `scope_key` only in `src/db/ops-store.ts` and migrations; `rejected_fts` writers
  additionally `src/redaction/derived.ts`. AT5 is unchanged.
- **AT4** (extended) no MCP tool name matches `/confirm|reject|revoke|review|decide|approve|redact|erase|purge|tombstone/`.
- **AT6** (changed, the CLI closure) `restoreScope` runs in the CLI without a service (architecture 11),
  and its replay needs writers, so today's assertion cannot stay as it is. New form: with the single
  edge `src/backup/restore.ts → src/redaction/replay.ts` cut, the closure of the CLI is clean as today
  (`CLI_FORBIDDEN_DIRS`, `WRITERS`); with the edge, the extra files are exactly the closure of
  `replay.ts`, listed in the test. A second test: `replayIntoCopy` refuses a path inside
  `<data dir>/scopes` (`target-in-scopes-dir`), so the CLI cannot write to a live file through it.
  Its route and name patterns are unchanged (`redact` stays forbidden). The rule "`vec_rule` named only
  by the vector store, its migration and the export deny list" is unchanged, hence `VECTOR_TABLES`.
- **AT7** (new) the ops app registers no route matching `/redact/`.
- **AT8** (new) `age-encryption` is imported only by `src/keys/age.ts`; `new Database(` only in the four
  files of section 4.1.

## 7. Journal and restore replay

Literal of `src/db/migrations/ops/0005-redaction-keys.ts` (owner of every ops table: `src/db/ops-store.ts`):

<!-- sql:ops0005 -->
```sql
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

ALTER TABLE backup_state ADD COLUMN last_copy_key_id TEXT;   -- the key the last copy of `backup run` was encrypted to
ALTER TABLE backup_state ADD COLUMN last_copy_sha256 TEXT CHECK (last_copy_sha256 IS NULL OR (length(last_copy_sha256) = 64 AND last_copy_sha256 NOT GLOB '*[^0-9a-f]*'));
ALTER TABLE backup_state ADD COLUMN proven_key_id TEXT;      -- the key that decrypted the copy in the last passed verify or probe
ALTER TABLE backup_state ADD COLUMN proven_at TEXT CHECK (proven_at IS NULL OR proven_at GLOB '????-??-??T??:??:??*Z');
```

Scope and ops are separate WAL files, so one transaction cannot span both. Order: **journal first**
(`state = 'journaled'`), then the scope transaction, then `purged`, `pending` or `litestream`. A crash
after the journal leaves a decided but unapplied redaction; replay applies it at the next open. The
journal is therefore the intent record, and the scope file converges to it. `seq` is
`1 + max(redaction.seq)` of the scope file, consecutive within a request.

**On every open** (`replayIntoLive`): `ScopeStoreOptions` gains `afterOpen?: (scope, db) => void`, wired
by `src/main.ts`, because `src/db/**` must not import `src/redaction/**`. `ScopeStore.check` calls it
after `migrate` and after the `versions-missing` check, before the scope answers.

1. Every journal entry of the scope that is missing in the file is inserted with its original `id`,
   `seq`, person, category and time, in `seq` order; the apply trigger does the rest, then the hooks of
   `DERIVED_PURGES` and `compact`.
2. Every tombstone of the file that is missing in the journal is copied into the journal (an
   `ops.sqlite` restored from an older state than the scope file; `backup run` copies `ops.sqlite` first,
   so a scope copy can be seconds newer). State `purged`.
3. Every entry in `journaled` or `pending` finishes its post-commit purge.

A failure locks the scope with the new `LockReason` `redaction-replay-failed` (`503 scope-locked`).
Replaying twice is a no-op.

**A scope transaction that fails in the running process** (step 9 of 5.5). The journal already holds the
decision, the file does not, and it must not answer as if nothing had been decided. So
`lockAfterFailedRedaction` closes the handle and locks the scope with `redaction-replay-failed`: the request
answers `503 scope-locked`, every later request on the scope too, the process log has one `redaction-failed`
line (scope and code, no ref, no text), no follow-up backup starts. The lock lasts until the next start of the
service, whose open runs the replay above; a transaction that fails again there stays locked.

**On a copy** (`replayIntoCopy(path, journal, {lexical, dataDir})`): used by `restoreScope`, and so by
the probe, and by `verifyScope`. Refuses a path inside `<data dir>/scopes`. **Reads the schema first**, on a
read-only handle (below). Opens the file through `openConnection` with `trusted_schema = OFF` and
`cell_size_check = ON` (a backup is untrusted, `openUntrusted`), runs `migrate` (a backup may be older than
the code), inserts the missing tombstones, runs the hooks, then checks `residue(db, journal targets)` (the
check reads the rows; a hit is the failed check `tombstones-applied`), `compact(db)`, closes. The `-wal` and
`-shm` files are gone after the last close.

**Schema check of a copy** (`src/db/copy-schema.ts`, before every writing open and in `inspectFile`, so
a file is judged before any row of it is read). The file's `sqlite_master` is compared with what fresh
in-memory migrations up to the file's own `meta.schema_version` produce, every row exactly: `type`, name, table and
SQL, for tables too, so an extra column or a table under a known name is refused like a trigger. There is no allowance
for lazily created tables: `LEXICAL_SCHEMA` runs after the migrations, and a file below version 3 that held `lex_*` could
not be replayed anyway, because migration 3 would fail on it. Anything else is the failed check `schema-expected` with
the detail `schema-unexpected: …`, counting per type `table`, `index`, `trigger`, `view` and `other` for whatever else the
`type` column holds (`TRIGGER` parses and fires like `trigger`), and never a name or text out of the file: no replay,
nothing linked. A trigger is code that would run in the writing open, in the service too, so a forged
`RAISE(IGNORE)` or a trigger that never ends gets no ground. A SQLite upgrade that changes the DDL of FTS5 shadow tables
would refuse older copies, so such an upgrade comes with this comparison in its review.

**A tombstone is its `id` and its `target`.** `replay` (`missingIn`), `tombstonesSubset`, `journal-newer`,
`redactionFacts` and so doctor's `redaction-journal` compare both, because a file can hold the journal's id on
a decoy target. Such a conflict is an error: `tombstone-conflict` fails `tombstones-applied` on a copy, and locks a live
scope (`redaction-replay-failed`). `applied` counts rows that were really inserted; fewer than asked
(`RAISE(IGNORE)`) is the same failure. `residue` looks at every journal target as well as at the file's tombstones.

**How far replay protects.** It knows only what the journal in use knows, and `ops.sqlite` is itself
restored from a copy:

| Restored | Journal | Result |
|---|---|---|
| An older scope copy, current `ops.sqlite` | complete | Replayed: the required proof of section 13. A copy older than the last passed verification is still refused (`not-older-than-last-verified`). One with fewer versions still warns, and the service locks it (D18) until `ops.sqlite` is rewound; the tombstones are in the file by then, so step 2 above brings them back into the journal. **So: scope files first, rewind `ops.sqlite` afterwards.** |
| Both, each from its newest copy (total loss) | as of the last `backup run` | The follow-up run of section 7.1 closes the window: a redaction is in the next copy within seconds. If that run failed, `doctor` is red (`redaction-backup`) and the window stays open until a run succeeds. |
| Both from one older time, no newer journal anywhere | as of then | `groundnote restore` **refuses** (`journal-not-newer`, section 7.2) unless the operator passes `--accept-lost-tombstones`, which names the risk in the report. |

Only a discarded key (section 9) protects a state the journal cannot reach (an operator who decrypts a
copy with `age` by hand bypasses `groundnote restore`), which is why rotation is recommended after an
erasure request. The warning of `restoreScope` for fewer versions reads `the service would lock this
file: <n> versions, ops.sqlite remembers <m>; restore ops.sqlite afterwards, tombstones are kept`, and
slice R7 rewrites `backup.md` to this order. A rewound `ops.sqlite` can also name an older current key in
`scope_key`; `doctor` reports that as `scope-keys`, and the operator registers the key again.

### 7.1 A redaction starts a backup at once (maintainer decision, 2026-11-06)

Decision: gelöscht bleibt gelöscht, so the newest copy must not hold the content for up to a day.

- After step 11 of 5.5 the route does not release the lock, it hands it to a detached follow-up, so no other job can get
  between the redaction and its copy. Once the answer has left, the follow-up clears the other scopes (4.4) and then
  calls `runBackup`, which runs the normal path (ops first, then every created scope, inspected, `backup_run` row).
  The lock goes when that ends. The answer does not wait; a person sees `backup` in the result.
- `started`: the follow-up holds the lock, and the run starts after the answer. `litestream`: nothing to copy (section 4.5);
  the follow-up only clears the other scopes.
- An exception of the detached run never reaches the request. It is caught and written as the process
  log line `redaction-backup-failed` (scope and code, no content), and so is an answer with `ok: false`
  (code `backup-run-failed`). `runBackup` records a failed item as `ok = 0` in its `backup_run` row; a refusal
  before the first file (`backup-directory-invalid`) leaves no row, only the log line and the unchanged
  `last_backup_at`.
- **Doctor `redaction-backup`** (service check, from `GET /ops/status`, per scope the newest
  `redaction_log.redacted_at` and `backup_state.last_backup_at`): `ok` when `last_backup_at` ≥ the
  newest redaction, or the scope has none; `warn` when not yet and the redaction is younger than 15
  minutes; `fail` when older; `skip` for `litestream` (reported by `redaction-purge`) and when the
  service is unreachable. A later successful run clears it: the state is derived, no new table.
- The result page reads the same two values, so a person sees whether the copy exists.
- Old archives in `backup.export_directory` follow section 8; the new archive comes with the next
  `backup nightly`.

### 7.2 Which journal a restore uses (maintainer decision, 2026-11-06)

`groundnote restore --to <path> --scope <s> [--from litestream|copy] [--journal <path>]
[--accept-lost-tombstones] [--json]`:

1. Journal source: `--journal <path>` if given (an `ops.sqlite`, opened read-only through
   `openUntrusted`), else `<data dir>/ops.sqlite` if it exists. Tombstones are applied from it
   automatically; there is no opt-in.
2. **`journal-not-newer`** when there is no such file, or when the journal lacks a tombstone that the
   restored copy holds, or lacks an entry that the newest readable `ops.sqlite.age` of `backup.directory`
   holds for this scope. The check runs before anything is linked to the target; the temporary file goes.
   Exit 3 with a failed check `journal-newer`, naming what is missing by count, not by target.
3. `--accept-lost-tombstones` turns that failure into the report's warning `tombstones may be lost: no
   journal newer than the restored state` and the restore goes on with whatever journal exists. Neither
   flag exists on `backup probe`: the probe always uses the live journal.
4. The report gains `journal: {path, entries, applied}`; `path` is the operator's own argument or the
   data dir path.
5. With `backup.kind = copy`, the report's field `ops_copy_unread` names why the newest `ops.sqlite.age` was not
   compared: `copy-missing`, `copy-not-encrypted`, `copy-not-regular`, `copy-unauthenticated`, `copy-undecryptable`,
   `backup-too-large`, `key-missing`, `copy-unreadable`; `null` when it was. The same stands as the warning
   `the newest ops copy was not read: <code>`, and `backup.md` says what to do. The restore goes on: the journal
   comparison is the one thing that is missing, and a host may have lost that copy.
6. **An `ops.sqlite` that cannot be read closes the restore** (`journal-unreadable`, a `RestoreRefused`, for `restore`
   and `restore --ops`): an explicit `--journal` that is missing or unreadable, and a live `<data dir>/ops.sqlite` that
   exists and is unreadable or fails the schema compare. These files name the discarded keys; reading none would open
   a destroyed key again. A file below version 5 is readable and simply records no discard.
7. **`restore --ops` compares with the current state.** When a live `ops.sqlite` or `--journal` exists: a copy that lacks a
   `redaction_log` entry, or does not record a discard of `scope_key`, fails the check `journal-newer` with
   `journal-not-newer: the copy lacks <n> journal entries and <m> key discards of the current state`, by count, and
   nothing is linked. `--accept-lost-tombstones` turns that into warnings. A grant disabled in the current state and
   active in the copy is the warning `disabled grants are active again: <grant ids>`, in every case: the operator must
   disable it again. Without either file there is nothing to compare, and the check says so in its detail.
8. **Every restored file is `0600` before it is checked and linked**, also what `litestream restore` wrote with the
   umask: the mode carries over with the link.

## 8. Export and backup behaviour

The commands stay the ones that exist (`backup run|probe|nightly|verify`, `restore`, `export`, `doctor`);
**there are no second commands**. What changes in them:

| File | Today | With this slice |
|---|---|---|
| `src/backup/fetch.ts` | `copyPath` = `<dir>/scopes/<scope>.sqlite`, `<dir>/ops.sqlite`; `copyFileSync`; synchronous | `<dir>/scopes/<scope>.sqlite.age`, `<dir>/ops.sqlite.age`. `fetchBackup`, `fetchOpsBackup` become **async** and take `identities`. `fetch-copy` checks size and `.mac` (below), then decrypts into `out` (`wx`, `0600`) with one `Decrypter` per identity and reports `key_id` (the header has no key id). No `.age` file but a plaintext copy at the old path → `{check: "fetch-copy", ok: false, detail: "copy-not-encrypted"}`, also a `.age` name holding `SQLite format 3\0`. A valid `.mac` but no identity fits → `copy-undecryptable`. `fetch-litestream` is unchanged |
| `src/backup/run.ts` | `VACUUM INTO` next to the target in `backup.directory`; `noRegression` opens the previous copy as plaintext | See below |
| `src/backup/restore.ts` | Synchronous; fetch, inspect, floor, `linkSync` | **Async**. Decrypts into `partial` in a private folder `.<target>.restore-*` (`0700`) next to the target, removed also on `SIGINT` and `SIGTERM`, inspects, adds the warning of section 7 and checks the journal (section 7.2), then `replayIntoCopy(partial, …)` and inspects again, floor, `linkSync`. A parent directory that a foreign user owns (root is no foreign user), or that group or others may write without the sticky bit, could swap that folder: `RestoreRefused` `target-dir-unsafe`. A target inside `backup.directory` or `backup.export_directory` would put plaintext where only ciphertext may lie: `RestoreRefused` `target-in-backup-dir`. New input `identities`, `lexical`; new checks `journal-newer`, `tombstones-replayed` (detail `<n> replayed`), `tombstones-applied` |
| `src/backup/verify.ts` | Fetch, inspect, compare | After the raw inspection the check `tombstones-subset`, then `replayIntoCopy` on its temporary file, so `export-hashes` compares like with like and needs no new exception. On success `proven_key_id`, `proven_at` |
| `src/backup/probe.ts` | Plaintext `.tar.gz` and `.sha256` from the restored file | `tombstones-subset` before the replay in `restoreScope` fails the scope. Archive encrypted (below); the `export` check also decrypts it once with the current identity and compares; `ProbeAnswer.scopes[].export.{bytes, sha256}` describe the ciphertext. `ops` gains `key_id`. On success `proven_key_id`, `proven_at` |
| `src/backup/compare.ts` | | Unchanged. The first draft's exception `redacted-since-backup` is not needed |
| `src/export/export.ts` | Allowlist of 14 tables | `EXPORTED_TABLES` gains `redaction`, `redaction_seal` (tombstones present in `history.jsonl`), redacted values appear as stored. `INDEX.md` lists a redacted rule as `redacted (<date>, <category>)` without statement; `<id>.md` of a redacted rule carries front matter `id`, `version`, `status`, `redacted: {at, category}` and no body. A rule that only lost its source is a normal file with the marker as quote. FTS tables are not exported. `lex_doc`, `lex_meta`, `vec_rule` are in `NOT_EXPORTED_TABLES` already |
| `src/http/routes/export.ts` | `.tar.gz`, `application/gzip` | `exportArchive` → `encryptBuffer` to the scope's **current recipient**, `application/octet-stream`, `<scope>-export-<UTC stamp>.tar.gz.age`. No `recipient=` parameter (decision 2). No key → `409 key-missing`; archive above `backup.max_plain_bytes` → `409 backup-too-large` |
| `groundnote export` | Writes `.tar.gz` | Writes `.tar.gz.age`. A person holding no identity cannot read it; the key holder decrypts: `age -d -i <key> f.tar.gz.age \| tar xz` |
| `src/ops/doctor/gather.ts` | `backupItems` looks at `.sqlite` | `.sqlite.age` |

**`backup run`, per file (architecture 11.1 step 3 changes):**

1. `work = mkdtemp("<data dir>/.backup-")`, `0700`. **The `VACUUM INTO` temporary file stays in the data
   directory**; no plaintext ever enters `backup.directory`.
2. `await snapshot(source, <work>/<name>)` (worker thread), then `inspect` as today.
3. Size above `backup.max_plain_bytes` → the item fails with `backup-too-large`.
4. **No regression, with the previous copy decrypted.** `<target>.age` exists → the same authenticated
   path as the fetch (below) into `<work>/previous.sqlite` with every non-discarded identity,
   `appendOnlyCounts`, remove. It fails the MAC or cannot be decrypted →
   `no-regression: previous copy unreadable: copy-unauthenticated` (or `copy-undecryptable`) and it stays
   untouched, as the rule "an unknown floor never lets a snapshot replace it" says today. A plaintext copy
   at the old path counts as the previous copy (the upgrade case); it moves to the work folder first. A previous
   copy or snapshot is counted only after its schema passed section 7 (`schema-unexpected` otherwise): a count runs
   what the schema holds, and a recursive view never ends. Only tables count as append-only.
   *Why decrypt instead of counts in `ops.sqlite`:* the floor keeps coming from the real file, the check
   also survives a restored older `ops.sqlite`, the ops copy needs no extra place, and it proves daily
   that the copy is readable. `key discard` needs a copy proven with the current key, so a discarded key
   never blocks this check (section 9).
5. Encrypt the snapshot by stream into `<work>/sealed.age`, and compute the MAC and the SHA-256 there, over
   those bytes. Only then write them into `tempPath("<target>.age")`, `.<file>.tmp-<uuid>` in `backup.directory`
   (ciphertext only, `wx`, `0600`, synced), write `<target>.age.mac` (below), holding the new MAC and the one of
   the copy still in place; `rename`, `fsync` of the directory. MAC and hash are never read back from
   `backup.directory`: whoever may write there can swap the temporary file during the run, and a value read from
   it would sign the swap. A swap before the `rename` puts a file at the target that its `.mac` does not prove
   (`copy-unauthenticated`) and whose hash is not the recorded one (`copy-replaced`).
   No current key, or no identity file for it → the item fails with `key-missing`, nothing is written.
6. Write `<target>.age.sha256` (`sha256sum` format, hash of the **ciphertext**) the same way; write
   `<target>.age.mac` again with the new MAC alone. `recordBackup` stores `last_copy_key_id`,
   `last_copy_sha256`. `RunAnswer` items gain `key_id`, `sha256`.
7. A plaintext copy at the old path stays. `backup.directory` is checked at the start of the run, and whoever may
   write in it can swap `scopes` for a link afterwards; a removal by name would then hit `<data dir>/scopes/<scope>.sqlite`.
   So the item keeps `ok: true` and names it in `detail` (`plaintext copy left: delete <path> by hand`), and `doctor`
   fails `backup-encrypted` until the operator has deleted it.
8. `rm -r work` in every case. Doctor's `stale-temp` learns `.backup-*`.

Node has no `unlinkat`, so a run pins `backup.directory` and `scopes` by `dev` and `ino` when it starts, `lstat`, never
through a link, and asks again right before every write, rename and delete in them; a rename stays inside the pinned
folder. A folder that changed fails the item (`<folder> changed during the run`) and keeps the old copy provable.

`ops.sqlite` first, as today, to the `@instance` key.

**Copy authentication (`<file>.mac`, `src/keys/mac.ts`).** age encrypts to a public recipient and proves no
origin: whoever may write to `backup.directory` and knows old plaintext could otherwise author a copy that
`restore` accepts. So `backup run` writes next to every `<scope>.sqlite.age` and `ops.sqlite.age` a
`<file>.mac`, one line `<key_id> <hex HMAC-SHA256>` over the bytes of the `.age` file. The MAC key is
`HKDF-SHA256(identity, salt = "", info = "groundnote copy mac v1", 32 bytes)` of the age identity the file was
encrypted to, so a host needs the identity to write a copy, not only the recipient. `.mac` is absent from a
Litestream replica (section 4.5).

- **The proof hangs on the key, not on the newest state.** Older copies out of restic pass as long as
  their key is not discarded. A discarded key does not count: its id is not among the usable identities,
  so the copy is `copy-unauthenticated`. `groundnote restore` reads the discarded ids for the scope and for
  `@instance` from `<data dir>/ops.sqlite` and from `--journal`.
- **Checked before decryption, in the fetch, in constant time.** The ciphertext first moves to
  `<out>.sealed` in the private folder of `out`, so what is checked is what is decrypted. A `.mac` that is
  missing, is no regular file, has another form or does not match gives `copy-unauthenticated`. There is no flag
  around it. A `.age` file above `backup.max_plain_bytes` plus the age overhead gives `backup-too-large`
  before anything is copied.
- **Only regular files are opened in `backup.directory`** (`openRegular`, `src/keys/age.ts`): `O_NOFOLLOW | O_NONBLOCK`
  and `fstat` on the one descriptor, which leaves no gap as `lstat` before `open` would. Anything else, a FIFO that
  would block the whole process or a link, gives `copy-not-regular`.
- **One file for a pair that cannot be replaced atomically.** A `.mac` holds at most two lines, and any line
  that matches counts. Before the `rename` of the `.age` it holds the MAC of the new copy and that of the one
  still in place; after the `rename` the new one alone. A crash on either side of the `rename` leaves a copy with
  a matching line, so a crash never invalidates the old copy, and a `.mac` is never older than its `.age`.
- `restore` of the newest ops copy (section 7.2) and `restore --ops` take the same path. A forged one is not
  read: `restore` warns (`ops_copy_unread`) and its journal comparison goes on without it, `restore --ops` refuses.

**`last_copy_sha256` is compared.** Only `backup run` writes to the target, so in `backup verify` and `backup
probe` a newest copy with another hash than the recorded one fails `copy-current` with the detail `copy-replaced`,
also for a pair with a valid MAC. A crash between `rename` and `recordBackup` fails the same way until the next
`backup run`; `backup nightly` runs one first. `restore` only warns, because an older state is legitimate
there. `ops.sqlite.age` has no recorded hash: only its MAC stands.

**Tombstone in the file, not in the journal.** In verify and probe it is the failed check
`tombstones-subset`, because the live journal is never older than a backup of it. In `restore` it is the
refusal `journal-not-newer` of section 7.2 (maintainer decision, 2026-11-06; decision 8), which
`--accept-lost-tombstones` turns into a warning.

**Nightly archive (D94).** `writeExport` writes `<export_directory>/<scope>/<scope>-export-<stamp>.tar.gz.age`
and `<file>.sha256` (hash of the ciphertext, `backup_state.export_sha256` likewise) through `writeNew`,
modes as today. Built from the restored file **after** the replay, so it holds no redacted content.

**Restoring `ops.sqlite`:** `groundnote restore --ops --to <path>` goes through `fetchOpsBackup`, the same
authenticated decryption as a scope copy, compares the schema with `opsMigrations` (`schema-expected`, the check of
section 7 for the family of `ops.sqlite`) and links the result to a target that must not exist. There is no journal and
no replay here: `ops.sqlite` holds the journal. `backup.kind = litestream` takes the replica through `--from litestream`;
it has no `.mac` (section 4.5), so only the schema compare stands.

**Readable without Groundnote, as an emergency path:** `age -d -i <key> <scope>.sqlite.age > restored.sqlite`,
`age -d -i <key> ops.sqlite.age > ops.sqlite` and `age -d -i <key> f.tar.gz.age | tar xz`. This checks neither the
`.mac` nor the schema, so it is no documented step of a restore (`backup.md`). An `age` or `rage` CLI on the
restoring host is therefore no operating requirement.

## 9. Crypto-shredding with per-scope age keys

**Library: `age-encryption`** (typage, Filippo Valsorda; 0.3.1, BSD-3-Clause; pure TypeScript on
`@noble/ciphers`, `@noble/curves`, `@noble/hashes`, `@noble/post-quantum`, `@scure/base`; ESM). Pinned
exactly, added to `NOTICE`. Reasons: the file format is the age standard, so an operator decrypts copies
and exports with the `age` or `rage` CLI without Groundnote; X25519 recipients let every encrypting path
use the public recipient only; no native build. **libsodium** offers the primitives but no file format.

Checked in the published 0.3.1 tarball (`dist/index.d.ts`, `dist/recipients.d.ts`, `dist/stream.js`,
README; 2026-11-06), since the package is not installed yet:

- **Streaming exists.** `Encrypter.encrypt(ReadableStream<Uint8Array>)` and `Decrypter.decrypt(ReadableStream)`
  return a `ReadableStreamWithSize`, in chunks of 64 KiB. A chunk is authenticated before it is enqueued,
  and the last-chunk flag is checked on flush, so a truncated file makes the stream fail; the caller
  removes its output file. `decryptFile` and `encryptFile` in `src/keys/age.ts` use
  `Readable.toWeb`/`Readable.fromWeb` with `pipeline`; the cipher runs on the main thread chunk by chunk,
  so the public listener keeps answering.
- **`generateX25519Identity()`, not `generateIdentity()`:** its documentation says the latter may
  return a post-quantum hybrid identity in future. `scope_key` takes the X25519 form alone, `age1` and 58 bech32
  characters without a `1`, so it refuses `age1pq1…`, `age1tag1…` and `age1tagpq1…` recipients. `identityToRecipient` derives the recipient.
- `Decrypter.decrypt` rejects with `no identity matched any of the file's recipients`, and an age header
  names no key. So `key_id` is found by trying one identity per `Decrypter`.
- Encryption needs the recipient only, but **writing a copy also needs the identity**, because its `.mac`
  is derived from it (section 8). The service holds it in any case: it reads the previous copy.

`backup.max_plain_bytes` (default 1 GiB) stays as a limit despite streaming: `backup-too-large` bounds disk
and time per file, and export archives are built in memory (`tarGz`).

**Interop test.** `test/keys/age-interop.test.ts` decrypts a copy and an export with the `age` CLI and the
reverse. The CLI is not installed locally: `it.skipIf(!ageCli)`, with the skip reason in the test name
("age CLI not installed; typage round trip covered by test/keys/age.test.ts"). The typage round trip,
the header (`age-encryption.org/v1`) and a wrong-key refusal always run.

**Key source.** `GROUNDNOTE_KEY_DIR` (environment, an absolute path). Layout: `instance/<key-id>.key` for
`ops.sqlite` copies, `scopes/<scope>/<key-id>.key` per scope; each file one line `AGE-SECRET-KEY-1…`, mode
`0600` (`0400` accepted), owner the service user; directories `0700` (`0500` accepted). The directory must
lie outside the data directory, `backup.directory` and `backup.export_directory`, and none of them inside
it: an overlap refuses the start (`key-dir-invalid`), and so does, with `GROUNDNOTE_REQUIRE_MOUNTED_DIRS=1` (the image), a folder on the device of `/`. A **missing** variable does not refuse the start:
reads keep working, and every path that would let data leave fails closed (`key-missing` on run, verify,
probe, export; `doctor` fails, and no dead-man ping is sent). `key_id` = `k` + first 12 hex characters of
SHA-256 of the recipient string. Identities are never logged, never in an error, never in `/v1/status` or
`/ops/status`; `key_id` may be. Files rather than environment variables because rotation needs several
identities per scope, and the environment is inherited by the Litestream and restic children the runner
spawns and is visible in `docker inspect`. The operator keeps a second copy of every identity in a vault,
or a lost disk makes all backups unreadable.

The service only reads the key directory (it may be a read-only mount). Keys are created by the CLI, which
writes the file (`O_EXCL`, `0600`) and then registers the public recipient over the ops socket; the service
checks that it can read the matching identity and records it in `scope_key`, so it stays the only writer of
`ops.sqlite`. Only a clear refusal (`4xx` with an error body) removes the new file again. A lost answer may have
committed, and then that file is the current key: it stays, and the CLI says to check `key list`. `backup run`
checks before it encrypts that the identity of the current key can be read and fits its recipient (`key-missing`
otherwise), so a readable copy is never replaced by one nobody here can open.

| CLI (ops socket) | Route | Result |
|---|---|---|
| `groundnote key create --scope <s>` \| `--instance` | `POST /ops/keys {scope, key_id, recipient}` | 201. A current key exists → `409 key-exists`; the identity is unreadable or mismatched → `409 key-unreadable`; unknown scope → `400 scope-unknown` |
| `groundnote key rotate --scope <s>` \| `--instance` | same route with `rotate: true` | 201: new key current, previous gets `rotated_at`, in one transaction. No current key → `409 key-missing` |
| `groundnote key list [--scope <s>] [--instance] [--json]` | `GET /ops/keys?scope=` | 200: ids, recipients, times, identity file present |
| `groundnote key discard --scope <s> --key <id> --confirm <id>` | `POST /ops/keys/discard {scope, key_id}` | 200, then the CLI deletes the file. Section below |

**Rotation and "discard old states":**

1. `groundnote key rotate --scope <s>`: new identity, registered as current; the previous key gets
   `rotated_at`. New copies and exports use only the new key.
2. `groundnote backup run`, then `groundnote backup probe --scope <s>` (or the next `backup nightly`):
   a copy encrypted to the new key passes the restore probe, so `proven_key_id` becomes the new key. There
   is no `--scope` on `backup run`, because `POST /ops/backup/run` copies every scope.
3. `groundnote key discard`: shows what becomes unreadable (every copy and export of the scope encrypted
   before `rotated_at`, that is every backup state older than the rotation, also content unrelated to the
   erasure) and needs `--confirm <old-id>`. The service refuses a current key (`409 key-is-current`) and
   refuses unless `proven_key_id` is the current key and `proven_at > rotated_at`
   (`409 discard-needs-verified-backup`; the instance key reads `$.ops.key_id` of the newest passed probe
   in `backup_run`). It records `discarded_at`; the CLI deletes the file. The operator destroys the vault
   copy (procedure; not verifiable).
4. Without an erasure request a rotated key becomes discardable when `rotated_at +
   backup.retention_days` has passed; `doctor` then warns.

After an `erasure-request` redaction the recommendation is rotate and discard; the alternative is waiting
until `readable_until`. Litestream replicas are not encrypted with the scope key; shredding there means
deleting the prefix and trusting the provider. Plaintext copies that an operator's restic took **before**
slice R5 are outside every key; they go when that retention ends.

## 10. Encryption at rest: volume encryption mandatory, SQLCipher rejected

**Decision: the operator must place `data/` on an encrypted volume** (LUKS/dm-crypt, FileVault,
BitLocker, ZFS native encryption, or an encrypted cloud block volume). `at_rest` is required in
`groundnote.json`, the only kind is `volume`, and the schema refuses `sqlcipher`. `doctor` checks the
volume (section 11).

**Measurement of 2026-11-06** (the contract's check, run locally with Node 24 on
`better-sqlite3-multiple-ciphers` 13.0.3, SQLite 3.53.4):

| Criterion of the contract | Result | Holds? |
|---|---|---|
| Binding with the `better-sqlite3` API | Same API | yes |
| FTS5, also `trigram`, on an encrypted file | Works | yes |
| The file is really encrypted | Header random; a plaintext search for a canary in the file finds nothing | yes |
| `VACUUM INTO` | Writes an encrypted copy; readable with the key, `SQLITE_NOTADB` without it | yes |
| `.backup` | **`db.backup()` fails: `SQLITE_ERROR: backup is not supported with incompatible source and target databases`** | **no** |
| Litestream | **Not supported**; maintainer on issue #777 (closed 2025-10-11): "We don't have plans to implement SQLCipher with Litestream" | **no** |
| License | MIT (binding, SQLite3 Multiple Ciphers); SQLite public domain | yes |
| `sqlite-vec` | Not used: stage b keeps vectors in a plain table (D101) | not needed |

**Result: the check does not hold**, so by the contract's own rule the encrypted volume is an operating
duty. Groundnote's own copies use `VACUUM INTO`, so `.backup` alone would not stop it; Litestream does, as
a supported backup kind. Apart from that, with the key on the same host SQLCipher protects against nothing
the volume does not already cover in this threat model, and it would put a single-maintainer native fork
and a second secret into every path. Backups and exports, the paths that leave the host, are encrypted by
age (section 9). Revisit when Litestream is dropped or supports it, or when a deployment cannot control its
volume.

## 11. `groundnote doctor`

`groundnote doctor` exists ([cli.md](cli.md) §6, D96). **The table, the status logic and the exit codes are
in cli.md §6, which wins over this section.** This slice adds nine ids to `CHECK_IDS` and changes five
rows; it adds no parallel command and no second report. Each check stays a pure function with typed input.

| Id | Where the facts come from | Function in |
|---|---|---|
| `secure-delete` | `GET /ops/status` `storage` (live pragmas of the service's handles) and per scope `fts_secure_delete_missing` | `checks-redaction.ts` |
| `redaction-journal` | `GET /ops/status`, per scope `journal_only`, `file_only` | same |
| `redaction-purge` | `GET /ops/status`, per scope counts per state, `oldest_open_at`, `oldest_foreign_scrub_at` and `export_strays` | same |
| `redaction-complete` | `GET /ops/status`, per scope `residue` (the service runs `residue(db)`) | same |
| `redaction-backup` | `GET /ops/status`, per scope `newest_redaction_at`, `last_backup_at` (section 7.1) | same |
| `key-dir` | `DoctorSystem.lstat` on `GROUNDNOTE_KEY_DIR` and below, against data dir, `backup.directory`, `backup.export_directory` | same |
| `scope-keys` | `GET /ops/status` `keys` (public), identity files on the host, `identityToRecipient` of `src/keys/age.ts` | same |
| `backup-encrypted` | New `DoctorSystem.readHead(path, bytes)` over `backup.directory` and `backup.export_directory` | same |
| `age-cli` | New `DoctorSystem.onPath` for `age`, `rage` on `PATH` (looked up, never run); `warn` for `copy` with neither, because the service uses typage and works without them, while decrypting a copy by hand and restoring `ops.sqlite` do not (section 8); `skip` for `litestream` | same |
| `stale-temp` (changed) | Also `.backup-*` in the data dir | `checks.ts` |
| `backup-age` (changed) | `.sqlite.age`, `ops.sqlite.age` | `service-checks.ts`, `gather.ts` |
| `at-rest` (changed) | `at_rest` is required now, so "without `at_rest`" is reported by `config-file`; the rest stays | `checks.ts` |
| `data-files` (changed) | Each entry has exactly its mode, as the table in cli.md §6 always said: also a special bit or a missing owner bit fails | `checks.ts` |
| `restore-probe` (changed) | `GET /ops/status` `scopes[].proven_key_id` against `keys[].discarded_at`: a proof on a discarded key fails; `/v1/status` reads the same from `ops.sqlite` | `service-checks.ts`, `gather.ts`, `src/http/routes/status.ts` |

**Doctor never opens a SQLite file** (cli.md §6: the service owns `ops.sqlite`); the first draft's "reads
files read-only" for the journal checks does not fit, and AT6 stays clean this way. With the service
unreachable these checks are `skip`. The service computes `scopes[].redaction` after `deps.scopes.open(scope)`,
as its `locked` field does today, so the replay has run; a locked scope is `fail` with its lock reason.

```ts
// src/ops/schemas.ts: additions to OpsStatus, optional like `usage`, so an older service gives `skip`
storage: z.object({ handles: z.array(z.object({ file: z.string(), secure_delete: z.number().int(), temp_store: z.number().int() })) }).optional(),
keys: z.array(z.object({ scope: z.string(), key_id: z.string(), recipient: z.string(), created_at: Instant,
  rotated_at: Instant.nullable(), discarded_at: Instant.nullable(), rotation_requested: z.boolean() })).optional(),
scopes[].redaction: z.object({ tombstones: z.number().int(), journal_only: z.array(z.string()), file_only: z.array(z.string()),
  states: z.record(z.enum(["journaled", "pending", "litestream", "purged"]), z.number().int()), oldest_open_at: Instant.nullable(), oldest_foreign_scrub_at: Instant.nullable(), export_strays: z.number().int(),
  residue: z.array(z.object({ target: z.string(), where: z.string() })), fts_secure_delete_missing: z.array(z.string()) }).optional(),
scopes[].proven_key_id: z.string().nullable().optional(),               // the key of the newest passed verify or probe
```

The checks also cover what a slice before them left to the operator: `backup-encrypted` fails a plaintext
`.tar.gz` in `backup.export_directory` also with `litestream`, and `scope-keys` warns when the identity file
of a discarded key still exists, because a crash between the service's `discarded_at` and the CLI's delete
would otherwise leave old copies readable unnoticed.

`GET /v1/status` keeps its subset of D99 (`backup-age`, `restore-probe`): a `redaction-*` status there
would tell a `read` grant that something was erased.

## 12. Configuration and environment contract

```ts
// src/config/file.ts (owner); groundnote.json is written by the operator
const AtRest = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("volume"), attested_at: CalendarDay.optional() }).strict(),
], { error: 'required: put the data dir on an encrypted volume, then set at_rest {"kind": "volume"} (docs/security/data-at-rest.md)' });
// ConfigFile: `at_rest: AtRest` (was `AtRest.optional()`), `keys: Keys.prefault({})`
const Keys = z.object({ rotation_days: z.number().int().min(30).max(3650).default(365) }).strict();

const BackupCommon = {
  retention_days: z.number().int().min(1).max(3650),                    // required: the operator's restic or Litestream retention = erasure deadline
  max_plain_bytes: z.number().int().min(1).default(1024 ** 3),
};
const Backup = z.discriminatedUnion("kind", [                           // a discriminated union has no .extend: per member
  z.object({ kind: z.literal("litestream"), target: z.url(), prefix: z.string().min(1), deadman_url: HttpUrl,
    export_directory: AbsolutePath.optional(), ...BackupCommon,
    bucket_encryption_attested_at: CalendarDay.optional() }).strict(),
  z.object({ kind: z.literal("copy"), directory: z.string().min(1), deadman_url: HttpUrl,
    export_directory: AbsolutePath.optional(), ...BackupCommon }).strict(),
]);
// Doctor is built: max_backup_age_hours, max_probe_age_hours, default 26, 1 … 336 (decision 1).
// src/config/env.ts: GROUNDNOTE_KEY_DIR (optional, absolute), start refusal `key-dir-invalid` on an overlap (section 9)
```

Files that must follow `at_rest` and `retention_days`: `examples/`, `src/ops/cli-config.ts` (`config init`),
`docs/configuration.md`, the README quickstart, the test fixtures.

| Contract | Owner (single writer) | Breaking |
|---|---|---|
| `redaction`, `redaction_seal` rows | `src/redaction/redact.ts`, `replay.ts`; seal: apply trigger | no (new tables) |
| redacted values of content columns | apply trigger (schema) | yes for readers of those columns (marker instead of text) |
| `<table>_redaction_only`, `*_not_redacted`, `redaction_apply` | migration 0006, later migrations by 3.6 | no (stricter or equal) |
| `REDACTION_COLUMNS`, marker constants | `src/db/redaction-columns.ts`, frozen per migration | no |
| `DERIVED_PURGES` | `src/redaction/derived.ts`; an index owner adds its entry | no |
| `redaction_log`, `redaction_purge`, `redaction_foreign_scrub`, `scope_key`, `backup_state` columns | `src/db/ops-store.ts` | no |
| right `redact`, `grant_redact_person_only` | `src/db/ops-store.ts`, ops migration 0005 | no (a new right) |
| `POST /v1/redactions`, preview routes | `src/http/routes/redactions.ts`, `src/approval/**` | no (new) |
| `Redacted` read shape | `src/domain/schemas.ts`, read paths of 5.6 | yes (new variant in read responses) |
| `409 redacted` on writes | guards + `src/http/errors.ts` | no (new code) |
| `read_source` in `search_log`, process log line `source-read` gone | `src/http/routes/sources.ts`, migration 0006 | no (D119) |
| archive deleted on redaction | `src/redaction/purge.ts` | no (D118) |
| encrypted export | `src/http/routes/export.ts` | **yes**, accepted (`.tar.gz` → `.tar.gz.age`, decision 2) |
| encrypted copy, `copy-not-encrypted` | `src/backup/**` | **yes**, accepted (decision 4) |
| `at_rest` required | `src/config/file.ts` | **yes**, accepted (decision 5) |
| `backup.retention_days` required | `src/config/file.ts` | **yes**, accepted (decision 10) |
| key files | operator via `groundnote key …` | no |

## 13. Slice plan

Order: R1 → R2 → R3 → R4; R5 after R1 (independent of R2–R4); R6 after R3 and R5; R7 last. Every slice ships
with its tests; `pnpm lint && pnpm typecheck && pnpm test` green. All of it merges as one branch before `0007`.

The **canary** used below: a token such as `qzxv<uuid without dashes>` written into every content column of
section 2 (statement, quote, excerpt, segment, attachment text and filename, title, sender, speaker, auth
address and results, entity name and alias, link reason and evidence, decision and review reason), searched
through the API so it also lands in `search_log` terms, and chosen so its trigrams occur nowhere else in the
fixture.

| Slice | Scope | Acceptance tests |
|---|---|---|
| **R1** storage hygiene | `applyStoragePragmas` on all four handle constructors; `Migration.afterCommit`, `compact`; start of `0006-redaction.ts` (FTS5 option, `optimize`); `at_rest` required | every handle type returns `secure_delete = 1`, `temp_store = 2`; every FTS5 `_config` has the option; canary rule re-indexed to other text, then checkpoint: byte scan of `.sqlite` and `-wal` finds no canary, and the **control** with `secure_delete = 0` does (proves the scan); an existing file with residue is clean after migrating; `at_rest` absent → `config-invalid`, `sqlcipher` → `config-invalid` |
| **R2** tombstone schema | `0006-redaction.ts` complete: tables, view, apply trigger, guards, insert guards, `entity_version_rules`, `search_log` rebuild; `src/db/redaction-columns.ts` with generator; `read_source` in the route | P1–P7 (section 3.5) |
| **R3b** follow-up and journal choice | section 7.1 and 7.2; check `redaction-backup` | a redaction starts a run whose copy holds no canary, the answer does not wait for it; a failing run gives `fail` after 15 minutes and clears with a later good run; `restore` without any journal → `journal-not-newer`, nothing linked; journal lacking a tombstone of the copy → same; `--journal` from another path applies its tombstones; `--accept-lost-tombstones` restores and warns |
| **R3** redaction core | `src/redaction/{targets,derived,purge,residue,redact,replay}.ts`, `src/domain/redacted.ts`, ops migration 0005, `afterOpen` hook, the vector-store filter of 4.3, AT1, AT2e, AT3, AT6 | **AC-1** byte scan (UTF-8, UTF-16LE/BE) of every file under the data dir finds no canary after redaction and finds it before (positive control); **AC-2** for every FTS5 table an `fts5vocab` instance table holds no canary term and no canary trigram; **AC-3** search for the canary returns no head, read returns `Redacted`; **AC-4** `search_log` terms, variants, stages hold no canary, `input_sha256` unchanged; `vec_rule` has no row of the rule, with a fake embedder the indexer does not write one again (section 4.3); crash after journal, before scope commit → next open converges; replay twice is a no-op; tombstone only in the file → back in the journal; restored older file gets its tombstones before it answers; restored with the current `ops.sqlite`, then `ops.sqlite` rewound: the next open brings the tombstones back into the journal; a no-op apply trigger in a copy fails `tombstones-applied` |
| **R4** approval flow | right `redact`; routes, pages and German texts of section 5; read shapes; `409 redacted` mapping; AT4, AT7 | CSRF missing or foreign origin → 403; service identity → 403 `channel-not-allowed`; a person with `decide` but no `redact` → 403; `POST /ops/grants` service with `redact` → 400 `validation-failed`, direct insert → `redact-person-only`; MCP has no tool, ops no route, CLI no command; preview expired, foreign identity, outdated → 409; wrong category → 400 `category-unknown`; `confirm` ≠ primary → 400; double redaction → 409 `already-redacted`; decision on a redacted rule → 409 `redacted`; a redaction during `backup run` → 409 `backup-running`; **P9:** entry page without `target`, a source without any rule is redacted, re-delivery into that scope → 409 `source-conflict`, into the other scope → 201; the same source id in two scopes needs `scope`; process log of the whole test holds no canary and no ref |
| **R5** keys and encrypted files | `src/keys/**`, `groundnote key …`, `/ops/keys…`; the file changes of section 8 | a copy and an export decrypt with typage and, where installed, with the `age` CLI; **AC-5** export (decrypted, untarred) holds no canary and holds the tombstone rows; **AC-6** after redaction and `backup run`, the decrypted copy holds no canary; no output contains `AGE-SECRET-KEY-1`; no plaintext appears in `backup.directory` during a run (a watcher on the directory sees only `.age`, `.sha256` and `.tmp-` files starting `age-encryption.org/v1`); a plaintext copy is refused by fetch, and run writes the `.age` copy beside it and names it without deleting it; `noRegression` with a smaller snapshot fails and keeps the old copy; undecryptable previous copy fails the item; file above `max_plain_bytes` → `backup-too-large`; discard without a proven new-key backup → 409; after discard the old copy no longer decrypts with the remaining identities; identities never appear in logs; nightly archive deleted by a redaction, the next one holds no canary |
| **R6** doctor | the nine checks and five changed rows of section 11, `OpsStatus` additions | per check one `ok` and one `fail` fixture (and `warn`, `skip` where defined); exit codes as cli.md §6; `/v1/status` unchanged |
| **R7** documentation | operating guide (volume mandatory, attestation, Litestream reseed, rotate and discard), `backup.md`, `configuration.md`, `cli.md` §5, `agents.md`, `glossary.md` (status, D-numbers), `security/threat-model.md`, `architecture.md` (sections 2, 5.1, 10, 11, 11.1, 11.2, 12), `llms.txt` | links resolve; no `D-R` number left outside section 14 of this document |

**Required proof (one test, `test/redaction/erasure-proof.test.ts`, on the real service paths; R5 closes it):**

1. **Before:** the canary is found in the scope file (positive control), so the scan works.
2. Redact every target that holds it, through `POST /v1/redactions`.
3. **After:** a plaintext search finds it in none of: the scope file, `-wal`, `-shm`; the indexes
   (`fts5vocab` of every FTS5 table, `vec_rule`, `lex_*`); `search_log`; the process log; a new
   `groundnote export` (decrypted, untarred); a **newly created** `backup run` copy (decrypted); the nightly
   archive of the next probe (decrypted).
   For an entity that survived a chain of merged duplicates, the tombstone with its preselected dependents leaves no
   name of the chain in the files, in `entity_fts`, in `entity_resolve` or in the export (D233).
4. **Older backup:** a copy taken before step 2 still holds it (decrypted, control). `restoreScope` of that
   copy, and the probe on it, end with a file that holds no canary and carries all tombstones **before** it
   is linked or compared; bringing such a file into service by hand answers only after `replayIntoLive`.

## 14. Deviations

Final numbers, merged into [abweichungen.md](abweichungen.md), section "Redaction and encryption (slice
15.2)". The provisional `D-R1…15` of the first draft map as named; `D-R12` (26 h is the contract's value)
and `D-R15` (against our own proposal, not the contract) are done and gone.

| # | Contract | Groundnote | Why | Was |
|---|---|---|---|---|
| D111 | Architecture invariants 1 and 3: history is append-only, the quote never changes after version 1. German contract: content columns become `NULL` or the marker `[gelöscht]`. | One exemption: the apply trigger of a tombstone sets content columns to redacted values (3.3), per column `NULL`, `'[]'`, `''`, `REDACTED_TEXT = '[redacted, see tombstone]'`, and fixed values for `source_auth` (3.2). | Erasure demands (GDPR Art. 17) must be honoured without losing the audit trail. Existing CHECKs forbid `NULL` and short values; no rebuild of the append-only tables. ASCII marker, English identifiers. | D-R1, D-R3 |
| D112 | Architecture section 4: no manual checkpoints, no `VACUUM`; pragmas list. | `secure_delete = ON`, `temp_store = MEMORY` on every handle; `TRUNCATE` checkpoint and `VACUUM` after migration 0006 and after each redaction; `optimize` on FTS5 in 0006, which the contract does not name. | Freed pages, the WAL, temporary files and FTS5 segments would otherwise keep removed content (measured, 4.1). | D-R2 |
| D113 | German contract: target may be a single version `regel/…@n`; the columns `aussage, zitat, sprecher, bezuege, stichworte, grund` and the source fields. | Whole rules and entities only; `source/manual:*` is no target. Additionally `decision.reason`, `review.reason`, `rule_version.source_link`, `source_auth`, and for a source `speaker` and `source_link` of citing versions; links touching the target are offered preselected. | A statement usually survives in the neighbouring versions (confirm copies it). The rest are copies of or comments on the removed content. | D-R4, D-R5 |
| D114 | German contract: `vorschau_id` held by the server, valid 15 minutes; `GET /freigabe/schwaerzen/vorschau?ziel=`, `POST /v1/schwaerzungen`; "nur Person". | Stateless HMAC-signed preview token (15 minutes) with a stamp, plus typed confirmation of the target. Routes `/approval/redact`, `/v1/redactions/preview`, `/v1/redactions`, with `scope` required; an entry page without `target`; a separate right `redact`, persons only; refused while a backup runs. German only on the page. | No new table, same pattern as the CSRF token; the typed ref prevents a mis-click on an irreversible step. A source ref has no scope. Not everyone who decides may erase (decision 3). The lock keeps a snapshot from outliving a tombstone. | D-R6 |
| D115 | German contract: `schluessel_rotieren: true` rotates. Architecture invariant 9: secrets only from the environment. | The request is journaled; rotation is `groundnote key rotate` by the operator. Age identities come from files under `GROUNDNOTE_KEY_DIR` (`0600`), and a missing variable does not refuse the start. | The service reads the key directory only (read-only mount). Several keys per scope for rotation; the environment leaks to spawned children and `docker inspect`. Reads must survive a key problem, and everything leaving the host fails closed. | D-R7, D-R9 |
| D116 | German contract: `verschluesselung.ruhe: sqlcipher \| volume`. Existing `at_rest` was optional. | `at_rest.kind: volume` only, required (start refusal), `sqlcipher` rejected. | The check does not hold, measured (section 10). Breaking accepted (decision 5). | D-R8 |
| D117 | Architecture section 12 and 11.1, D93: plaintext copies at `<dir>/scopes/<scope>.sqlite`, temporary file next to the target. | `backup run` writes `.sqlite.age` and `ops.sqlite.age` plus `.sha256`, the `VACUUM INTO` temporary file stays in the data directory; fetch refuses plaintext (`copy-not-encrypted`); run writes the `.age` copy, leaves a plaintext copy for the operator and names it (`detail`, `backup-encrypted`); `noRegression` decrypts the previous copy. | A copy must be encrypted before it leaves the data dir; an operator `sqlite3 .backup` cannot do that. Breaking accepted (decision 4). | D-R10 |
| D118 | D71, D94: export `.tar.gz`, nightly plaintext. German contract: on redaction the export is regenerated at once and older exports in the export folder are deleted. Architecture 11.2: Groundnote never deletes old archives. | `.tar.gz.age` to the **scope key only**, no `recipient=`, `.sha256` of the ciphertext. A redaction deletes the scope's archives at once; the next `backup nightly` writes the new one. | Exports at rest are backups too and must be shreddable; an export to a reader's own key would be out of reach (decision 2). The new archive comes from the restored backup, like every nightly one (D94); no export is better than one built in the request path. | D-R11, D-R13 |
| D119 | German contract: rows in `abruf`/`rueckmeldung` naming the target are cleared. D92: `read_source` only in the process log. | `search_log` `terms`, `variants`, `stages` → `'[]'` by ref and by removed name tokens; `feedback` and `input_sha256` stay. `read_source` is an operation of the CHECK now and `GET /v1/sources/:id` writes a `search_log` row instead of its process log line. | `feedback` holds refs only; the hash cannot be reversed without the text. The rebuild happens once. | D-R14 |
| D120 | German contract: Litestream "nur mit Bucket-Verschlüsselung", shredding means deleting the prefix. | Same, plus the reseed procedure with `groundnote backup reseeded` (4.5), which records the operator's statement; `doctor` warns until then. The replica's history is discarded. | The replica keeps old pages until its retention ends, and Groundnote cannot see the bucket (decision 7). | new |

## 15. Glossary additions

Merged into [glossary.md](glossary.md), section "Redaction and encryption".

## 16. Decided (maintainer decision, 2026-11-06)

1. `doctor`: a backup is too old from **26 h** (default, configurable). Built already.
2. **Export only to the scope key.** No `recipient=` of the reader (sections 5, 8, 9; D118).
3. **Separate right `redact`, persons only;** not everyone with `decide` may erase. A service grant with `redact` is refused (section 5.1).
4. **Breaking accepted:** plaintext copies are refused, operators use `groundnote backup run`.
5. **Breaking accepted:** `at_rest` is required in `groundnote.json`; without it the service does not start.
6. Message ids and thread ids stay as identifiers.
7. Litestream: the reseed procedure after a redaction is accepted; the replica's history is discarded.

8. **A rewound state must not bring content back:** `restore` applies the newest available journal and refuses without one, unless `--accept-lost-tombstones` (section 7.2).
9. **A redaction starts a backup at once;** a failure turns `doctor` red (section 7.1).
10. **`backup.retention_days` is required**, a further break of existing configs next to `at_rest`: the answer names the expiry date, and a guessed default would state a false erasure deadline.

Points 8 to 10 were decided by the maintainers ("gelöscht bleibt gelöscht"), 2026-11-06.

### 16.1 Named in this document without a maintainer decision

- **AT6 changes form** (section 6): the CLI closure gains the closure of `replay.ts` because `restoreScope`
  runs without a service and must replay. The alternative is that `groundnote restore` needs the service.
- **A redaction is refused while a backup runs** (`409 backup-running`), instead of waiting.

## 17. Sources (retrieved 2026-11-05 and 2026-11-06)

- npm registry via `npm view` and `npm pack`: `age-encryption` 0.3.1 (version, license, dependencies; types,
  stream code and README of the published tarball, 2026-11-06); via `pnpm view` (2026-11-05):
  `better-sqlite3-multiple-ciphers` 13.0.3, `better-sqlite3` 13.0.3.
- Measurement of SQLCipher: local script, 2026-11-06, Node 24 (section 10). Measurement of FTS5 secure delete,
  the guards and the `source` rebuild: scratch runs through `node:sqlite`, SQLite 3.53.4, 2026-11-06.
- Litestream issue #777 "Add SQLCipher (Encrypted SQLite) Support to Litestream", closed 2025-10-11;
  Litestream configuration reference as cited in [security/data-at-rest.md](security/data-at-rest.md).
- [SQLite: `ALTER TABLE`](https://www.sqlite.org/lang_altertable.html) (rename checks the schema; the
  procedure with `foreign_keys = OFF`), confirmed by the measurement above.
