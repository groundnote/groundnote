import type { Db } from "../../connection.js";
import type { Migration } from "../../migrate.js";
import { replaceOnce } from "./0008-feeders.js";

/** The updates of the three identity tables in `redaction_apply`, as `redactionSql(REDACTION_COLUMNS)` prints them. */
const IDENTITY_UPDATES = "UPDATE entity_identifier SET value = NULL, evidence = NULL, display_name = NULL WHERE NEW.target = 'entity/' || entity_id; UPDATE entity_merge SET reason = '[redacted, see tombstone]' WHERE (NEW.target = 'entity/' || from_id OR NEW.target = 'entity/' || into_id); UPDATE entity_split SET reason = '[redacted, see tombstone]' WHERE NEW.target IN (SELECT 'entity/' || m.from_id FROM entity_merge m WHERE m.id = merge_id UNION ALL SELECT 'entity/' || m.into_id FROM entity_merge m WHERE m.id = merge_id);";

/**
 * `redaction_apply` with the identity updates before the source versions, where the generator puts them. It
 * patches the stored trigger instead of printing a whole one, so the columns an earlier migration added
 * (0012: `details`, `reading`) stay cleared.
 */
function redactionApply(db: Db): string {
  const stored = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'redaction_apply'").get() as { sql: string } | undefined)?.sql;
  if (stored === undefined) throw new Error("0014: trigger redaction_apply is not in sqlite_master");
  const patched = replaceOnce(stored, " UPDATE source_version SET", ` ${IDENTITY_UPDATES} UPDATE source_version SET`, "source versions of redaction_apply");
  return `DROP TRIGGER redaction_apply;\n${patched};`;
}


/**
 * Identity across channels (docs/memory.md §4, docs/memory/identity.md).
 *
 * `entity_identifier`: what a channel proves of an entity. A `(kind, system, value)` belongs to at most
 * one active entity: the partial unique index and `entity_identifier_held`. A row only ends, and only once.
 * `value` is the one column a tombstone empties to `NULL`, so redacted rows never collide in the index.
 *
 * `entity_merge` and `entity_split`: append-only records of a person's decision (D301). The given-up
 * entity gets an archive version in the same transaction; a split revives it with a revert version,
 * which `entity_version_rules` now allows exactly for the version a split names.
 *
 * `identity_ensure`: the key of `IdentityPort.ensure`, so a window, a retry or a new profile finds the
 * entity an earlier call made; derived, so a tombstone of the entity deletes its rows. `relation_hold`: a link of `RELATION_JUDGED_LINKS` waiting for its verdict.
 */
export const migration: Migration = {
  version: 14,
  build: redactionApply,
  sql: `
CREATE TABLE entity_identifier (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  entity_id TEXT NOT NULL REFERENCES entity(id),
  kind TEXT NOT NULL CHECK (kind IN ('email','aad_object_id','jamie_participant','phone_e164','domain','notion_user','clickup_user','external')),
  system TEXT CHECK (system IS NULL OR (length(system) BETWEEN 2 AND 32 AND system GLOB '[a-z]*' AND system NOT GLOB '*[^a-z0-9-]*')),
  value TEXT CHECK (value IS NULL OR length(value) BETWEEN 1 AND 320),
  role_address INTEGER NOT NULL CHECK (role_address IN (0,1)),
  origin TEXT NOT NULL CHECK (origin IN ('deterministic','proposed','human')),
  evidence TEXT CHECK (evidence IS NULL OR length(evidence) BETWEEN 1 AND 1000),
  display_name TEXT CHECK (display_name IS NULL OR length(display_name) BETWEEN 1 AND 200),
  display_as_of TEXT CHECK (display_as_of IS NULL OR display_as_of GLOB '????-??-??T??:??:??*Z'),
  valid_from TEXT NOT NULL CHECK (valid_from GLOB '????-??-??T??:??:??*Z'),
  valid_until TEXT CHECK (valid_until IS NULL OR valid_until GLOB '????-??-??T??:??:??*Z'),
  created_by TEXT NOT NULL CHECK (length(created_by) BETWEEN 1 AND 200),
  ended_by TEXT CHECK (ended_by IS NULL OR length(ended_by) BETWEEN 1 AND 200),
  CHECK ((kind = 'external') = (system IS NOT NULL)),
  CHECK (role_address = 0 OR kind = 'email'),
  CHECK ((display_name IS NULL) = (display_as_of IS NULL) OR value IS NULL),
  CHECK ((valid_until IS NULL) = (ended_by IS NULL)),
  CHECK (valid_until IS NULL OR valid_until >= valid_from),
  CHECK (origin <> 'deterministic' OR created_by = 'code' OR created_by GLOB 'person:*'),
  CHECK (origin <> 'human' OR created_by GLOB 'person:*'));
CREATE UNIQUE INDEX entity_identifier_active ON entity_identifier(kind, coalesce(system, ''), value) WHERE valid_until IS NULL;
CREATE INDEX entity_identifier_entity ON entity_identifier(entity_id, valid_until);
CREATE TRIGGER entity_identifier_in_scope BEFORE INSERT ON entity_identifier
WHEN NEW.id IS NOT (SELECT scope FROM meta) || '-i' || printf('%04d', NEW.seq)
BEGIN SELECT RAISE(ABORT, 'identifier-id-not-in-scope'); END;
CREATE TRIGGER entity_identifier_held BEFORE INSERT ON entity_identifier BEGIN
  SELECT RAISE(ABORT, 'identifier-open') WHERE NEW.valid_until IS NOT NULL OR NEW.value IS NULL;
  SELECT RAISE(ABORT, 'identifier-held') WHERE EXISTS (SELECT 1 FROM entity_identifier i
    WHERE i.valid_until IS NULL AND i.kind = NEW.kind AND i.system IS NEW.system AND i.value = NEW.value);
  SELECT RAISE(ABORT, 'entity-archived') WHERE (SELECT status FROM entity_current WHERE id = NEW.entity_id) IS NOT 'unconfirmed'
    AND (SELECT status FROM entity_current WHERE id = NEW.entity_id) IS NOT 'active';
END;
CREATE TRIGGER entity_identifier_no_delete BEFORE DELETE ON entity_identifier BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TABLE entity_merge (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  from_id TEXT NOT NULL REFERENCES entity(id),
  into_id TEXT NOT NULL REFERENCES entity(id),
  from_version INTEGER NOT NULL CHECK (from_version >= 2),
  decided_by TEXT NOT NULL CHECK (decided_by GLOB 'person:*'),
  decided_by_identity TEXT NOT NULL,
  decided_at TEXT NOT NULL CHECK (decided_at GLOB '????-??-??T??:??:??*Z'),
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 1000),
  moved TEXT NOT NULL CHECK (json_valid(moved) AND json_type(moved, '$.identifiers') = 'array' AND json_type(moved, '$.links') = 'array'),
  CHECK (from_id <> into_id));
CREATE INDEX entity_merge_from ON entity_merge(from_id, seq);
CREATE INDEX entity_merge_into ON entity_merge(into_id, seq);
CREATE TRIGGER entity_merge_in_scope BEFORE INSERT ON entity_merge
WHEN NEW.id IS NOT (SELECT scope FROM meta) || '-m' || printf('%04d', NEW.seq)
BEGIN SELECT RAISE(ABORT, 'merge-id-not-in-scope'); END;
CREATE TRIGGER entity_merge_once BEFORE INSERT ON entity_merge BEGIN
  SELECT RAISE(ABORT, 'merge-open') WHERE EXISTS (SELECT 1 FROM entity_merge m WHERE m.from_id = NEW.from_id
    AND NOT EXISTS (SELECT 1 FROM entity_split s WHERE s.merge_id = m.id));
  SELECT RAISE(ABORT, 'merge-version') WHERE NOT EXISTS (SELECT 1 FROM entity_version v WHERE v.id = NEW.from_id
    AND v.version = NEW.from_version AND v.change = 'archive' AND v.channel = 'approval');
END;
CREATE TRIGGER entity_merge_no_delete BEFORE DELETE ON entity_merge BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TABLE entity_split (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  merge_id TEXT NOT NULL UNIQUE REFERENCES entity_merge(id),
  revived_version INTEGER NOT NULL CHECK (revived_version >= 3),
  decided_by TEXT NOT NULL CHECK (decided_by GLOB 'person:*'),
  decided_by_identity TEXT NOT NULL,
  decided_at TEXT NOT NULL CHECK (decided_at GLOB '????-??-??T??:??:??*Z'),
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 1000),
  moved_back TEXT NOT NULL CHECK (json_valid(moved_back) AND json_type(moved_back, '$.identifiers') = 'array' AND json_type(moved_back, '$.links') = 'array'),
  undecided TEXT NOT NULL CHECK (json_valid(undecided) AND json_type(undecided, '$.identifiers') = 'array' AND json_type(undecided, '$.links') = 'array'));
CREATE TRIGGER entity_split_in_scope BEFORE INSERT ON entity_split
WHEN NEW.id IS NOT (SELECT scope FROM meta) || '-s' || printf('%04d', NEW.seq)
BEGIN SELECT RAISE(ABORT, 'split-id-not-in-scope'); END;
CREATE TRIGGER entity_split_no_delete BEFORE DELETE ON entity_split BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TABLE identity_ensure (
  source_id TEXT NOT NULL,
  type TEXT NOT NULL,
  name_key TEXT NOT NULL,
  entity_id TEXT NOT NULL REFERENCES entity(id),
  created_at TEXT NOT NULL CHECK (created_at GLOB '????-??-??T??:??:??*Z'),
  PRIMARY KEY (source_id, type, name_key));
CREATE TRIGGER identity_ensure_no_update BEFORE UPDATE ON identity_ensure BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TABLE relation_hold (
  link_id TEXT PRIMARY KEY REFERENCES link(id),
  held_at TEXT NOT NULL CHECK (held_at GLOB '????-??-??T??:??:??*Z'),
  clock_from TEXT NOT NULL CHECK (clock_from GLOB '????-??-??T??:??:??*Z'),
  settled_at TEXT CHECK (settled_at IS NULL OR settled_at GLOB '????-??-??T??:??:??*Z'),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('adopted','person')),
  CHECK ((settled_at IS NULL) = (outcome IS NULL))) WITHOUT ROWID;
CREATE INDEX relation_hold_open ON relation_hold(held_at) WHERE settled_at IS NULL;
CREATE TRIGGER relation_hold_update BEFORE UPDATE ON relation_hold WHEN NOT (OLD.settled_at IS NULL AND NEW.link_id IS OLD.link_id
  AND NEW.held_at IS OLD.held_at AND NEW.clock_from IS NOT NULL AND NEW.clock_from >= OLD.clock_from)
BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER relation_hold_no_delete BEFORE DELETE ON relation_hold BEGIN SELECT RAISE(ABORT, 'append-only'); END;

-- A split revives the entity a merge archived: the revert version a split row names, and nothing else.
DROP TRIGGER entity_version_rules;
CREATE TRIGGER entity_version_rules BEFORE INSERT ON entity_version BEGIN
  SELECT RAISE(ABORT, 'version-gap') WHERE NEW.version <>
    1 + coalesce((SELECT max(version) FROM entity_version WHERE id = NEW.id), 0);
  SELECT RAISE(ABORT, 'invalid-transition') WHERE (NEW.version = 1) <> (NEW.change = 'create');
  SELECT RAISE(ABORT, 'terminal-state') WHERE
    (SELECT status FROM entity_version WHERE id = NEW.id AND version = NEW.version - 1) = 'archived'
    AND NOT (NEW.change = 'revert' AND NEW.channel = 'approval' AND EXISTS (SELECT 1 FROM entity_split s
      JOIN entity_merge m ON m.id = s.merge_id WHERE m.from_id = NEW.id AND m.from_version = NEW.version - 1
        AND s.revived_version = NEW.version));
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
-- Redaction (docs/redaction.md 3.2): generated from src/db/redaction-columns.ts, stored as text.
CREATE TRIGGER entity_identifier_update_guard BEFORE UPDATE ON entity_identifier WHEN NOT (NEW.seq IS OLD.seq AND NEW.id IS OLD.id AND NEW.entity_id IS OLD.entity_id AND NEW.kind IS OLD.kind AND NEW.system IS OLD.system AND NEW.role_address IS OLD.role_address AND NEW.origin IS OLD.origin AND NEW.display_as_of IS OLD.display_as_of AND NEW.valid_from IS OLD.valid_from AND NEW.created_by IS OLD.created_by AND ((OLD.valid_until IS NULL AND NEW.valid_until IS NOT NULL AND NEW.ended_by IS NOT NULL AND NEW.value IS OLD.value AND NEW.display_name IS OLD.display_name AND NEW.evidence IS OLD.evidence) OR (NEW.valid_until IS OLD.valid_until AND NEW.ended_by IS OLD.ended_by AND EXISTS (SELECT 1 FROM redaction_open WHERE target = 'entity/' || OLD.entity_id) AND NEW.value IS NULL AND NEW.evidence IS NULL AND NEW.display_name IS NULL))) BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER entity_identifier_not_redacted BEFORE INSERT ON entity_identifier WHEN EXISTS (SELECT 1 FROM redaction WHERE target = 'entity/' || NEW.entity_id) BEGIN SELECT RAISE(ABORT, 'redacted'); END;
CREATE TRIGGER entity_merge_redaction_only BEFORE UPDATE ON entity_merge WHEN NOT (NEW.seq IS OLD.seq AND NEW.id IS OLD.id AND NEW.from_id IS OLD.from_id AND NEW.into_id IS OLD.into_id AND NEW.from_version IS OLD.from_version AND NEW.decided_by IS OLD.decided_by AND NEW.decided_by_identity IS OLD.decided_by_identity AND NEW.decided_at IS OLD.decided_at AND NEW.moved IS OLD.moved AND EXISTS (SELECT 1 FROM redaction_open WHERE (target = 'entity/' || OLD.from_id OR target = 'entity/' || OLD.into_id)) AND NEW.reason IS '[redacted, see tombstone]') BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER entity_merge_not_redacted BEFORE INSERT ON entity_merge WHEN EXISTS (SELECT 1 FROM redaction WHERE (target = 'entity/' || NEW.from_id OR target = 'entity/' || NEW.into_id)) BEGIN SELECT RAISE(ABORT, 'redacted'); END;
CREATE TRIGGER entity_split_redaction_only BEFORE UPDATE ON entity_split WHEN NOT (NEW.seq IS OLD.seq AND NEW.id IS OLD.id AND NEW.merge_id IS OLD.merge_id AND NEW.revived_version IS OLD.revived_version AND NEW.decided_by IS OLD.decided_by AND NEW.decided_by_identity IS OLD.decided_by_identity AND NEW.decided_at IS OLD.decided_at AND NEW.moved_back IS OLD.moved_back AND NEW.undecided IS OLD.undecided AND EXISTS (SELECT 1 FROM redaction_open WHERE target IN (SELECT 'entity/' || m.from_id FROM entity_merge m WHERE m.id = OLD.merge_id UNION ALL SELECT 'entity/' || m.into_id FROM entity_merge m WHERE m.id = OLD.merge_id)) AND NEW.reason IS '[redacted, see tombstone]') BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER entity_split_not_redacted BEFORE INSERT ON entity_split WHEN EXISTS (SELECT 1 FROM redaction WHERE target IN (SELECT 'entity/' || m.from_id FROM entity_merge m WHERE m.id = NEW.merge_id UNION ALL SELECT 'entity/' || m.into_id FROM entity_merge m WHERE m.id = NEW.merge_id)) BEGIN SELECT RAISE(ABORT, 'redacted'); END;
`,
};
