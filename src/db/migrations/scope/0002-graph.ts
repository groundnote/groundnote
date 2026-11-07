import type { Migration } from "../../migrate.js";

/** Knowledge graph (docs/graph.md §3): entities with history, closure, trigram FTS, links, reviews. */
export const migration: Migration = {
  version: 2,
  sql: `
CREATE TABLE search_log_new (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL, grant_id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('mcp','api','approval','proactive','task')),
  operation TEXT NOT NULL CHECK (operation IN ('search','read_rule','list_rules','provenance',
    'propose','list_proposals','list_rejected','decide','store_source','feedback','list_scopes','status',
    'resolve_entity','read_entity','create_entity','move_entity','update_entity','propose_link','list_links',
    'list_structure','review_structure','archive_entity','export')),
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
DROP TABLE feedback;
DROP TABLE search_log;
ALTER TABLE search_log_new RENAME TO search_log;
ALTER TABLE feedback_new RENAME TO feedback;

CREATE TABLE entity (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK (created_at GLOB '????-??-??T??:??:??*Z'),
  created_by TEXT NOT NULL CHECK (created_by IN ('human','agent','import')));
CREATE TRIGGER entity_in_scope BEFORE INSERT ON entity
WHEN NEW.scope IS NOT (SELECT scope FROM meta) OR NEW.id IS NOT NEW.scope || '-e' || printf('%04d', NEW.seq)
BEGIN SELECT RAISE(ABORT, 'entity-id-not-in-scope'); END;

CREATE TABLE entity_version (
  id TEXT NOT NULL REFERENCES entity(id),
  version INTEGER NOT NULL CHECK (version >= 1),
  type TEXT NOT NULL CHECK (length(type) BETWEEN 2 AND 30 AND type NOT GLOB '*[^a-z0-9_]*'),
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 200),
  aliases TEXT NOT NULL CHECK (json_valid(aliases) AND json_type(aliases) = 'array' AND json_array_length(aliases) <= 20),
  parent_id TEXT REFERENCES entity(id),
  status TEXT NOT NULL CHECK (status IN ('active','unconfirmed','archived')),
  valid_from TEXT NOT NULL CHECK (valid_from GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  valid_to TEXT CHECK (valid_to IS NULL OR valid_to GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  evidence TEXT CHECK (evidence IS NULL OR length(evidence) BETWEEN 1 AND 1000),
  change TEXT NOT NULL CHECK (change IN ('create','move','update','confirm','revert','archive')),
  channel TEXT NOT NULL CHECK (channel IN ('mcp','api','approval')),
  changed_by TEXT NOT NULL,
  changed_at TEXT NOT NULL CHECK (changed_at GLOB '????-??-??T??:??:??*Z'),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  PRIMARY KEY (id, version),
  CHECK (parent_id IS NULL OR parent_id <> id),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK ((status = 'archived') = (valid_to IS NOT NULL)),
  CHECK ((channel = 'approval') = (change IN ('confirm','revert','archive'))),
  CHECK (channel <> 'approval' OR changed_by GLOB 'person:*'),
  CHECK (change <> 'create' OR status = 'unconfirmed'),
  CHECK (change <> 'confirm' OR status = 'active'),
  CHECK (change <> 'archive' OR status = 'archived'));

CREATE VIEW entity_current AS SELECT v.* FROM entity_version v
WHERE v.version = (SELECT max(w.version) FROM entity_version w WHERE w.id = v.id);

CREATE TABLE entity_closure (
  ancestor_id TEXT NOT NULL REFERENCES entity(id),
  descendant_id TEXT NOT NULL REFERENCES entity(id),
  depth INTEGER NOT NULL CHECK (depth >= 0),
  PRIMARY KEY (ancestor_id, descendant_id),
  CHECK ((depth = 0) = (ancestor_id = descendant_id))) WITHOUT ROWID;
CREATE INDEX entity_closure_up ON entity_closure(descendant_id, depth);
CREATE INDEX entity_closure_down ON entity_closure(ancestor_id, depth);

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
    WHERE c.ancestor_id = NEW.id AND c.depth = 1 AND k.status <> 'archived');
END;

CREATE VIRTUAL TABLE entity_fts USING fts5(name, aliases, tokenize = 'trigram');

CREATE TABLE link (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  from_ref TEXT NOT NULL, to_ref TEXT NOT NULL,
  type TEXT NOT NULL CHECK (length(type) BETWEEN 3 AND 40 AND type NOT GLOB '*[^a-z_]*'),
  origin TEXT NOT NULL CHECK (origin IN ('deterministic','proposed','human')),
  confidence REAL CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  reason TEXT CHECK (reason IS NULL OR length(trim(reason)) > 0),
  evidence TEXT CHECK (evidence IS NULL OR length(evidence) BETWEEN 1 AND 1000),
  valid_from TEXT NOT NULL CHECK (valid_from GLOB '????-??-??T??:??:??*Z'),
  valid_to TEXT CHECK (valid_to IS NULL OR valid_to GLOB '????-??-??T??:??:??*Z'),
  created_at TEXT NOT NULL CHECK (created_at GLOB '????-??-??T??:??:??*Z'),
  created_by TEXT NOT NULL,
  CHECK (from_ref <> to_ref),
  CHECK ((origin = 'proposed') = (confidence IS NOT NULL)),
  CHECK (origin = 'deterministic' OR reason IS NOT NULL),
  CHECK ((origin = 'deterministic') = (created_by = 'code')),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK (substr(from_ref, 1, 5) = 'rule/' OR substr(from_ref, 1, 7) IN ('source/','entity/') OR substr(from_ref, 1, 11) = 'attachment/'),
  CHECK (substr(to_ref, 1, 5) = 'rule/' OR substr(to_ref, 1, 7) IN ('source/','entity/') OR substr(to_ref, 1, 11) = 'attachment/'));
CREATE UNIQUE INDEX link_open ON link(from_ref, type, to_ref) WHERE valid_to IS NULL;
CREATE INDEX link_to ON link(to_ref, type);

CREATE TRIGGER link_in_scope BEFORE INSERT ON link
WHEN NEW.id IS NOT (SELECT scope FROM meta) || '-l' || printf('%04d', NEW.seq)
BEGIN SELECT RAISE(ABORT, 'link-id-not-in-scope'); END;
CREATE TRIGGER link_endpoints BEFORE INSERT ON link BEGIN
  SELECT RAISE(ABORT, 'link-endpoint-unknown') WHERE NOT (
       EXISTS (SELECT 1 FROM rule WHERE 'rule/' || id = NEW.from_ref)
    OR EXISTS (SELECT 1 FROM entity WHERE 'entity/' || id = NEW.from_ref)
    OR EXISTS (SELECT 1 FROM source WHERE 'source/' || id = NEW.from_ref)
    OR EXISTS (SELECT 1 FROM source_attachment WHERE 'attachment/' || source_id || '#' || n = NEW.from_ref));
  SELECT RAISE(ABORT, 'link-endpoint-unknown') WHERE NOT (
       EXISTS (SELECT 1 FROM rule WHERE 'rule/' || id = NEW.to_ref)
    OR EXISTS (SELECT 1 FROM entity WHERE 'entity/' || id = NEW.to_ref)
    OR EXISTS (SELECT 1 FROM source WHERE 'source/' || id = NEW.to_ref)
    OR EXISTS (SELECT 1 FROM source_attachment WHERE 'attachment/' || source_id || '#' || n = NEW.to_ref));
  SELECT RAISE(ABORT, 'entity-archived') WHERE EXISTS (SELECT 1 FROM entity_current
    WHERE status = 'archived' AND 'entity/' || id IN (NEW.from_ref, NEW.to_ref));
END;
CREATE TRIGGER link_end_once BEFORE UPDATE ON link WHEN NOT (OLD.valid_to IS NULL AND NEW.valid_to IS NOT NULL
  AND NEW.seq IS OLD.seq AND NEW.id IS OLD.id AND NEW.from_ref IS OLD.from_ref AND NEW.to_ref IS OLD.to_ref
  AND NEW.type IS OLD.type AND NEW.origin IS OLD.origin AND NEW.confidence IS OLD.confidence
  AND NEW.reason IS OLD.reason AND NEW.evidence IS OLD.evidence AND NEW.valid_from IS OLD.valid_from
  AND NEW.created_at IS OLD.created_at AND NEW.created_by IS OLD.created_by)
BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TABLE review (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  target TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('confirm','reject','revert')),
  decided_by TEXT NOT NULL CHECK (decided_by GLOB 'person:*'),
  decided_by_identity TEXT NOT NULL,
  decided_at TEXT NOT NULL CHECK (decided_at GLOB '????-??-??T??:??:??*Z'),
  reason TEXT,
  new_version INTEGER,
  CHECK (target GLOB 'entity/*@*' OR target GLOB 'link/*'),
  CHECK (verdict <> 'reject' OR target GLOB 'link/*'),
  CHECK (verdict <> 'revert' OR target GLOB 'entity/*'),
  CHECK (verdict = 'confirm' OR length(trim(coalesce(reason, ''))) > 0));
CREATE UNIQUE INDEX review_once ON review(target);
CREATE TRIGGER review_in_scope BEFORE INSERT ON review
WHEN NEW.id IS NOT (SELECT scope FROM meta) || '-r' || printf('%04d', NEW.seq)
BEGIN SELECT RAISE(ABORT, 'review-id-not-in-scope'); END;

CREATE TRIGGER entity_no_update BEFORE UPDATE ON entity BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER entity_no_delete BEFORE DELETE ON entity BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER entity_version_no_update BEFORE UPDATE ON entity_version BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER entity_version_no_delete BEFORE DELETE ON entity_version BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER review_no_update BEFORE UPDATE ON review BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER review_no_delete BEFORE DELETE ON review BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER link_no_delete BEFORE DELETE ON link BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
