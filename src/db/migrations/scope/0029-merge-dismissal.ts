import type { Migration } from "../../migrate.js";

/**
 * A person's "these are not one" for a set of merge candidates (docs/memory/entity-merge.md, D381): the only
 * fact a merge proposal adds, because the proposals themselves are computed on read. Append-only; ids,
 * the decider and the time only, no text a redaction would have to reach. Every member is an entity of this
 * file, so a dismissal never spans two scopes.
 */
export const migration: Migration = {
  version: 29,
  sql: `
CREATE TABLE entity_merge_dismissal (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  members TEXT NOT NULL CHECK (json_valid(members) AND json_type(members) = 'array' AND json_array_length(members) BETWEEN 2 AND 51),
  decided_by TEXT NOT NULL CHECK (decided_by GLOB 'person:*'),
  decided_by_identity TEXT NOT NULL,
  decided_at TEXT NOT NULL CHECK (decided_at GLOB '????-??-??T??:??:??*Z'));
CREATE TRIGGER entity_merge_dismissal_in_scope BEFORE INSERT ON entity_merge_dismissal
WHEN NEW.id IS NOT (SELECT scope FROM meta) || '-d' || printf('%04d', NEW.seq)
BEGIN SELECT RAISE(ABORT, 'dismissal-id-not-in-scope'); END;
CREATE TRIGGER entity_merge_dismissal_members BEFORE INSERT ON entity_merge_dismissal
WHEN EXISTS (SELECT 1 FROM json_each(NEW.members) j WHERE j.type <> 'text' OR NOT EXISTS (SELECT 1 FROM entity e WHERE e.id = j.value))
  OR (SELECT count(DISTINCT j.value) FROM json_each(NEW.members) j) <> json_array_length(NEW.members)
BEGIN SELECT RAISE(ABORT, 'dismissal-member-unknown'); END;
CREATE TRIGGER entity_merge_dismissal_no_update BEFORE UPDATE ON entity_merge_dismissal BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER entity_merge_dismissal_no_delete BEFORE DELETE ON entity_merge_dismissal BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
