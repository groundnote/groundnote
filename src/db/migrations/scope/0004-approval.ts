import type { Migration } from "../../migrate.js";

/**
 * Approval modes (docs/approval-modes.md §7): classification, source_auth, secret_finding; `decision`
 * rebuilt with `origin`, `mode`, `classification_id` and kind `retract` plus the policy guards;
 * `search_log` and `feedback` rebuilt for the new operations. Rebuilds keep every id and the
 * `sqlite_sequence` value of the AUTOINCREMENT tables.
 */
export const migration: Migration = {
  version: 4,
  sql: `
CREATE TABLE classification (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id TEXT NOT NULL, version INTEGER NOT NULL,
  ruleset TEXT NOT NULL CHECK (ruleset GLOB 'r[1-9]*'),
  mode TEXT NOT NULL CHECK (mode IN ('autonomous','classified','manual')),
  classes TEXT NOT NULL CHECK (json_valid(classes) AND json_type(classes) = 'array'),
  exceptions TEXT NOT NULL CHECK (json_valid(exceptions) AND json_type(exceptions) = 'array'),
  patterns TEXT NOT NULL CHECK (json_valid(patterns) AND json_type(patterns) = 'array'),
  detector TEXT NOT NULL CHECK (json_valid(detector) AND json_type(detector) = 'array'),
  sender TEXT NOT NULL CHECK (sender IN ('internal','external','none')),
  sender_basis TEXT NOT NULL,
  model TEXT CHECK (model IS NULL),
  outcome TEXT NOT NULL CHECK (outcome IN ('auto','review')),
  reasons TEXT NOT NULL CHECK (json_valid(reasons) AND json_type(reasons) = 'array'),
  basis TEXT NOT NULL,
  classified_at TEXT NOT NULL CHECK (classified_at GLOB '????-??-??T??:??:??*Z'),
  FOREIGN KEY (rule_id, version) REFERENCES rule_version(rule_id, version),
  UNIQUE (rule_id, version),
  CHECK (outcome = 'review' OR (json_array_length(exceptions) = 0 AND json_array_length(reasons) = 0
                                AND mode <> 'manual' AND sender <> 'none')),
  CHECK (outcome = 'auto' OR json_array_length(reasons) >= 1));
CREATE TRIGGER classification_guard BEFORE INSERT ON classification WHEN NEW.outcome = 'auto' BEGIN
  SELECT RAISE(ABORT, 'auto-unchecked-quote') WHERE (SELECT source_id FROM rule_version
    WHERE rule_id = NEW.rule_id AND version = NEW.version) GLOB 'manual:*';
  SELECT RAISE(ABORT, 'auto-supersedes') WHERE (SELECT supersedes FROM rule_version
    WHERE rule_id = NEW.rule_id AND version = NEW.version) IS NOT NULL;
END;

CREATE TABLE source_auth (
  source_id TEXT PRIMARY KEY REFERENCES source(id),
  from_address TEXT NOT NULL CHECK (length(from_address) BETWEEN 3 AND 320
                                    AND from_address = lower(from_address) AND instr(from_address, '@') > 1),
  authentication_results TEXT NOT NULL CHECK (json_valid(authentication_results)
    AND json_type(authentication_results) = 'array' AND json_array_length(authentication_results) BETWEEN 1 AND 20)
) WITHOUT ROWID;
CREATE TRIGGER source_auth_mail_only BEFORE INSERT ON source_auth
WHEN (SELECT kind FROM source WHERE id = NEW.source_id) IS NOT 'mail'
BEGIN SELECT RAISE(ABORT, 'auth-not-mail'); END;

CREATE TABLE secret_finding (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT REFERENCES source(id),
  ruleset TEXT NOT NULL, patterns TEXT NOT NULL CHECK (json_valid(patterns) AND json_type(patterns) = 'array'),
  grant_id TEXT NOT NULL, channel TEXT NOT NULL CHECK (channel IN ('mcp','api')),
  found_at TEXT NOT NULL CHECK (found_at GLOB '????-??-??T??:??:??*Z'));

CREATE TABLE decision_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id TEXT NOT NULL, version INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('confirm','reject','revoke','review','retract')),
  origin TEXT NOT NULL CHECK (origin IN ('grant','auto')),
  decided_by TEXT NOT NULL,
  decided_by_identity TEXT,
  decided_at TEXT NOT NULL CHECK (decided_at GLOB '????-??-??T??:??:??*Z'),
  reason TEXT, new_version INTEGER,
  mode TEXT CHECK (mode IS NULL OR mode IN ('autonomous','classified')),
  classification_id INTEGER REFERENCES classification(id),
  FOREIGN KEY (rule_id, version) REFERENCES rule_version(rule_id, version),
  FOREIGN KEY (rule_id, new_version) REFERENCES rule_version(rule_id, version),
  CHECK (origin = 'grant' OR kind = 'confirm'),
  CHECK ((origin = 'auto') = (decided_by GLOB 'policy@r[1-9]*')),
  CHECK ((origin = 'auto') = (mode IS NOT NULL AND classification_id IS NOT NULL)),
  CHECK (origin = 'auto' OR decided_by GLOB 'person:*' OR (kind = 'retract' AND decided_by GLOB 'service:*')),
  CHECK ((decided_by GLOB 'person:*') = (decided_by_identity IS NOT NULL)),
  CHECK (kind NOT IN ('reject','revoke','retract') OR length(trim(coalesce(reason, ''))) > 0),
  CHECK (kind = 'review' OR new_version IS NOT NULL),
  CHECK (new_version IS NULL OR new_version > version));
INSERT INTO decision_new (id, rule_id, version, kind, origin, decided_by, decided_by_identity, decided_at, reason,
                          new_version, mode, classification_id)
  SELECT id, rule_id, version, kind, 'grant', decided_by, decided_by_identity, decided_at, reason, new_version, NULL, NULL
  FROM decision;
DELETE FROM sqlite_sequence WHERE name = 'decision_new';
INSERT INTO sqlite_sequence (name, seq) SELECT 'decision_new', seq FROM sqlite_sequence WHERE name = 'decision';
DROP TABLE decision;
ALTER TABLE decision_new RENAME TO decision;
CREATE UNIQUE INDEX decision_one_auto ON decision(classification_id) WHERE classification_id IS NOT NULL;

CREATE TRIGGER decision_auto_guard BEFORE INSERT ON decision WHEN NEW.origin = 'auto' BEGIN
  SELECT RAISE(ABORT, 'auto-without-classification') WHERE NOT EXISTS (SELECT 1 FROM classification c
    WHERE c.id = NEW.classification_id AND c.rule_id = NEW.rule_id AND c.version = NEW.version
      AND c.outcome = 'auto' AND c.mode = NEW.mode AND 'policy@' || c.ruleset = NEW.decided_by);
  SELECT RAISE(ABORT, 'auto-unchecked-quote') WHERE (SELECT source_id FROM rule_version
    WHERE rule_id = NEW.rule_id AND version = NEW.version) GLOB 'manual:*';
  SELECT RAISE(ABORT, 'auto-changed-content') WHERE NOT EXISTS (SELECT 1 FROM rule_version p
    JOIN rule_version n ON n.rule_id = p.rule_id AND n.version = NEW.new_version
    WHERE p.rule_id = NEW.rule_id AND p.version = NEW.version AND p.status = 'proposed' AND n.status = 'confirmed'
      AND p.supersedes IS NULL AND n.supersedes IS NULL AND n.kind IS p.kind AND n.statement IS p.statement
      AND n.keywords IS p.keywords AND n.relations IS p.relations AND n.valid_from IS p.valid_from
      AND n.said_at IS p.said_at AND n.speaker IS p.speaker);
END;
CREATE TRIGGER decision_retract_guard BEFORE INSERT ON decision WHEN NEW.kind = 'retract' BEGIN
  SELECT RAISE(ABORT, 'not-auto-adopted') WHERE coalesce((SELECT origin FROM decision
    WHERE rule_id = NEW.rule_id AND kind IN ('confirm','review') ORDER BY id DESC LIMIT 1), 'grant') <> 'auto';
  SELECT RAISE(ABORT, 'invalid-transition') WHERE NOT EXISTS (SELECT 1 FROM rule_version n
    WHERE n.rule_id = NEW.rule_id AND n.version = NEW.new_version AND n.status = 'superseded' AND n.superseded_by IS NULL);
END;

CREATE TABLE search_log_new (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL, grant_id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('mcp','api','approval','proactive','task')),
  operation TEXT NOT NULL CHECK (operation IN ('search','read_rule','list_rules','provenance',
    'propose','list_proposals','list_rejected','decide','store_source','feedback','list_scopes','status',
    'resolve_entity','read_entity','create_entity','move_entity','update_entity','propose_link','list_links',
    'list_structure','review_structure','archive_entity','export','retract','list_exceptions','list_auto')),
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

CREATE TRIGGER classification_no_update BEFORE UPDATE ON classification BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER classification_no_delete BEFORE DELETE ON classification BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER source_auth_no_update BEFORE UPDATE ON source_auth BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER source_auth_no_delete BEFORE DELETE ON source_auth BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER secret_finding_no_update BEFORE UPDATE ON secret_finding BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER secret_finding_no_delete BEFORE DELETE ON secret_finding BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER decision_no_update BEFORE UPDATE ON decision BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER decision_no_delete BEFORE DELETE ON decision BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
