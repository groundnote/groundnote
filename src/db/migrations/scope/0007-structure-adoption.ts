import type { Migration } from "../../migrate.js";

/**
 * Structure adoption (docs/structure-adoption.md §4): side tables, so the policy writes no
 * `entity_version`, `review` or `link` row and their person-only CHECKs stay as they are (D141).
 * `search_log` is not rebuilt (D149).
 */
export const migration: Migration = {
  version: 7,
  sql: `
CREATE TABLE structure_classification (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target TEXT NOT NULL CHECK (target GLOB 'entity/*@*' OR target GLOB 'link/*'),
  ruleset TEXT NOT NULL CHECK (ruleset GLOB 's[1-9]*'),
  mode TEXT NOT NULL CHECK (mode IN ('autonomous','classified','manual')),
  exceptions TEXT NOT NULL CHECK (json_valid(exceptions) AND json_type(exceptions) = 'array'),
  detector TEXT NOT NULL CHECK (json_valid(detector) AND json_type(detector) = 'array'),
  outcome TEXT NOT NULL CHECK (outcome IN ('auto','review')),
  reasons TEXT NOT NULL CHECK (json_valid(reasons) AND json_type(reasons) = 'array'),
  basis TEXT NOT NULL,
  classified_at TEXT NOT NULL CHECK (classified_at GLOB '????-??-??T??:??:??*Z'),
  CHECK (outcome = 'review' OR (json_array_length(exceptions) = 0 AND json_array_length(reasons) = 0 AND mode <> 'manual')),
  CHECK (outcome = 'auto' OR json_array_length(reasons) >= 1));
CREATE INDEX structure_classification_target ON structure_classification(target, id);
CREATE INDEX structure_classification_limit ON structure_classification(id) WHERE basis = 'daily-limit';
CREATE INDEX entity_version_parent ON entity_version(parent_id);

CREATE TABLE structure_adoption (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target TEXT NOT NULL UNIQUE,
  classification_id INTEGER NOT NULL UNIQUE REFERENCES structure_classification(id),
  mode TEXT NOT NULL CHECK (mode IN ('autonomous','classified')),
  decided_by TEXT NOT NULL CHECK (decided_by GLOB 'policy@s[1-9]*'),
  decided_at TEXT NOT NULL CHECK (decided_at GLOB '????-??-??T??:??:??*Z'));
CREATE INDEX structure_adoption_at ON structure_adoption(decided_at);

CREATE TABLE structure_release (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_id TEXT NOT NULL UNIQUE REFERENCES entity(id));

CREATE TRIGGER structure_classification_guard BEFORE INSERT ON structure_classification WHEN NEW.outcome = 'auto' BEGIN
  SELECT RAISE(ABORT, 'auto-scope-question') WHERE EXISTS (SELECT 1 FROM entity_version v
    WHERE 'entity/' || v.id || '@' || v.version = NEW.target AND v.change = 'create' AND v.parent_id IS NULL);
END;
CREATE TRIGGER structure_adoption_guard BEFORE INSERT ON structure_adoption BEGIN
  SELECT RAISE(ABORT, 'auto-without-classification') WHERE NOT EXISTS (SELECT 1 FROM structure_classification c
    WHERE c.id = NEW.classification_id AND c.target = NEW.target AND c.outcome = 'auto' AND c.mode = NEW.mode
      AND 'policy@' || c.ruleset = NEW.decided_by);
  SELECT RAISE(ABORT, 'auto-already-reviewed') WHERE EXISTS (SELECT 1 FROM review r WHERE r.target = NEW.target);
  SELECT RAISE(ABORT, 'auto-target-invalid') WHERE NOT (
    EXISTS (SELECT 1 FROM link l WHERE 'link/' || l.id = NEW.target AND l.origin = 'proposed' AND l.valid_to IS NULL)
    OR EXISTS (SELECT 1 FROM entity_version v WHERE 'entity/' || v.id || '@' || v.version = NEW.target
      AND v.channel <> 'approval' AND v.change IN ('create','move','update')));
  SELECT RAISE(ABORT, 'auto-link-type') WHERE EXISTS (SELECT 1 FROM link l
    WHERE 'link/' || l.id = NEW.target AND l.type IN ('same_as','contradicts'));
END;

CREATE TABLE move_request (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  entity_id TEXT NOT NULL REFERENCES entity(id),
  base_version INTEGER NOT NULL CHECK (base_version >= 1),
  from_parent TEXT REFERENCES entity(id),
  to_parent TEXT REFERENCES entity(id),
  subtree_size INTEGER NOT NULL CHECK (subtree_size >= 1),
  holds_below INTEGER NOT NULL CHECK (holds_below IN (0, 1)),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  channel TEXT NOT NULL CHECK (channel IN ('mcp','api')),
  requested_by TEXT NOT NULL,
  requested_at TEXT NOT NULL CHECK (requested_at GLOB '????-??-??T??:??:??*Z'),
  status TEXT NOT NULL CHECK (status IN ('open','applied','declined')),
  decided_by TEXT CHECK (decided_by IS NULL OR decided_by GLOB 'person:*'),
  decided_by_identity TEXT,
  decided_at TEXT CHECK (decided_at IS NULL OR decided_at GLOB '????-??-??T??:??:??*Z'),
  decision_reason TEXT,
  new_version INTEGER,
  CHECK ((status = 'open') = (decided_by IS NULL)),
  CHECK ((decided_by IS NULL) = (decided_by_identity IS NULL)),
  CHECK ((decided_by IS NULL) = (decided_at IS NULL)),
  CHECK ((status = 'applied') = (new_version IS NOT NULL)),
  CHECK (status <> 'declined' OR length(trim(coalesce(decision_reason, ''))) > 0));
CREATE INDEX move_request_entity ON move_request(entity_id, base_version);
CREATE UNIQUE INDEX move_request_one_open ON move_request(entity_id) WHERE status = 'open';

CREATE TABLE move_request_member (
  request_id TEXT NOT NULL REFERENCES move_request(id),
  entity_id TEXT NOT NULL REFERENCES entity(id),
  PRIMARY KEY (request_id, entity_id)) WITHOUT ROWID;
CREATE INDEX move_request_member_entity ON move_request_member(entity_id, request_id);
CREATE TRIGGER move_request_member_no_update BEFORE UPDATE ON move_request_member BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER move_request_member_no_delete BEFORE DELETE ON move_request_member BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER move_request_in_scope BEFORE INSERT ON move_request
WHEN NEW.id IS NOT (SELECT scope FROM meta) || '-q' || printf('%04d', NEW.seq)
BEGIN SELECT RAISE(ABORT, 'move-request-id-not-in-scope'); END;
CREATE TRIGGER move_request_open BEFORE INSERT ON move_request WHEN NEW.status <> 'open'
BEGIN SELECT RAISE(ABORT, 'invalid-transition'); END;
CREATE TRIGGER move_request_no_delete BEFORE DELETE ON move_request BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TRIGGER structure_classification_no_update BEFORE UPDATE ON structure_classification BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER structure_classification_no_delete BEFORE DELETE ON structure_classification BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER structure_adoption_no_update BEFORE UPDATE ON structure_adoption BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER structure_adoption_no_delete BEFORE DELETE ON structure_adoption BEGIN SELECT RAISE(ABORT, 'append-only'); END;

DROP TRIGGER redaction_apply;
CREATE TRIGGER redaction_apply AFTER INSERT ON redaction BEGIN UPDATE source SET title = CASE WHEN title IS NULL THEN NULL ELSE '[redacted, see tombstone]' END, sender = NULL, link = NULL, excerpt = CASE WHEN excerpt IS NULL THEN NULL ELSE '[redacted, see tombstone]' END, fulltext_sha256 = CASE WHEN fulltext_sha256 IS NULL THEN NULL ELSE '' END WHERE NEW.target = 'source/' || id; UPDATE source_segment SET speaker = NULL, text = '[redacted, see tombstone]' WHERE NEW.target = 'source/' || source_id; UPDATE source_attachment SET filename = '[redacted, see tombstone]', external = NULL, text = CASE WHEN text IS NULL THEN NULL ELSE '[redacted, see tombstone]' END WHERE NEW.target = 'source/' || source_id; UPDATE source_auth SET from_address = 'redacted@redacted.invalid', authentication_results = '["[redacted, see tombstone]"]' WHERE NEW.target = 'source/' || source_id; UPDATE rule_version SET statement = '[redacted, see tombstone]', quote = '[redacted, see tombstone]', source_link = NULL, speaker = NULL, relations = '[]', keywords = '[]', reason = '[redacted, see tombstone]' WHERE NEW.target = 'rule/' || rule_id; UPDATE rule_version SET quote = '[redacted, see tombstone]', source_link = NULL, speaker = NULL WHERE NEW.target = 'source/' || source_id; UPDATE decision SET reason = '[redacted, see tombstone]' WHERE NEW.target = 'rule/' || rule_id AND reason IS NOT NULL; UPDATE entity_version SET name = '[redacted, see tombstone]', aliases = '[]', evidence = NULL, reason = '[redacted, see tombstone]' WHERE NEW.target = 'entity/' || id; UPDATE link SET reason = CASE WHEN reason IS NULL THEN NULL ELSE '[redacted, see tombstone]' END, evidence = NULL WHERE NEW.target = 'link/' || id; UPDATE review SET reason = '[redacted, see tombstone]' WHERE (target = NEW.target OR substr(target, 1, length(NEW.target) + 1) = NEW.target || '@') AND reason IS NOT NULL; UPDATE move_request SET reason = '[redacted, see tombstone]', decision_reason = CASE WHEN decision_reason IS NULL THEN NULL ELSE '[redacted, see tombstone]' END WHERE (NEW.target = 'entity/' || entity_id OR NEW.target = 'entity/' || from_parent OR NEW.target = 'entity/' || to_parent); INSERT INTO redaction_seal (redaction_seq) VALUES (NEW.seq); END;
CREATE TRIGGER move_request_update_guard BEFORE UPDATE ON move_request WHEN NOT (NEW.seq IS OLD.seq AND NEW.id IS OLD.id AND NEW.entity_id IS OLD.entity_id AND NEW.base_version IS OLD.base_version AND NEW.from_parent IS OLD.from_parent AND NEW.to_parent IS OLD.to_parent AND NEW.subtree_size IS OLD.subtree_size AND NEW.holds_below IS OLD.holds_below AND NEW.channel IS OLD.channel AND NEW.requested_by IS OLD.requested_by AND NEW.requested_at IS OLD.requested_at AND ((OLD.status = 'open' AND NEW.status <> 'open' AND NEW.reason IS OLD.reason AND (NEW.decision_reason IS NULL OR NEW.decision_reason = '[redacted, see tombstone]' OR NOT EXISTS (SELECT 1 FROM redaction WHERE (target = 'entity/' || NEW.entity_id OR target = 'entity/' || NEW.from_parent OR target = 'entity/' || NEW.to_parent)))) OR (NEW.status IS OLD.status AND NEW.decided_by IS OLD.decided_by AND NEW.decided_by_identity IS OLD.decided_by_identity AND NEW.decided_at IS OLD.decided_at AND NEW.new_version IS OLD.new_version AND EXISTS (SELECT 1 FROM redaction_open WHERE (target = 'entity/' || OLD.entity_id OR target = 'entity/' || OLD.from_parent OR target = 'entity/' || OLD.to_parent)) AND NEW.reason IS '[redacted, see tombstone]' AND NEW.decision_reason IS (CASE WHEN OLD.decision_reason IS NULL THEN NULL ELSE '[redacted, see tombstone]' END)))) BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER move_request_not_redacted BEFORE INSERT ON move_request WHEN EXISTS (SELECT 1 FROM redaction WHERE (target = 'entity/' || NEW.entity_id OR target = 'entity/' || NEW.from_parent OR target = 'entity/' || NEW.to_parent)) BEGIN SELECT RAISE(ABORT, 'redacted'); END;
`,
};
