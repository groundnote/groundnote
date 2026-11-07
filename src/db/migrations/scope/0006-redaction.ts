import type { Migration } from "../../migrate.js";

/**
 * Redaction (docs/redaction.md 3.1, the literal of section 3.1 verbatim): FTS5 secure delete with a
 * compaction after the commit, tombstones, the one apply trigger, the guards and the rebuild of
 * `search_log` and `feedback`. The triggers are the output of `redactionSql(REDACTION_COLUMNS)` as it
 * stands at this version; frozen once merged, so it imports nothing from the registry.
 */
export const migration: Migration = {
  version: 6,
  afterCommit: "vacuum",
  sql: `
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
`,
};
