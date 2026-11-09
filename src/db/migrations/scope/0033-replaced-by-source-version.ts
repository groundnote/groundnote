import type { Migration } from "../../migrate.js";

/**
 * A replacement gets its cause (D410): `expired` as before (D393, the successor took over the key of an expired
 * proposal), or `source-version`, a new own version of the source retired a never-confirmed extraction proposal
 * filed from an older one. A re-extracted quote names its successor in `by_rule_id`; what the newest version no
 * longer carries is replaced without one (NULL). `source_version` is the version that retired it, set exactly for
 * `source-version`. Every row stored so far was an expiry. SQLite cannot change a CHECK or a NOT NULL in place, so
 * the table is rebuilt; the view and the triggers that read it are dropped first, because the rename re-parses
 * them, and created again unchanged except for the trigger of 0030, now split by cause.
 */
export const migration: Migration = {
  version: 33,
  sql: `
DROP TRIGGER proposal_expiry_open;
DROP TRIGGER proposal_restore_not_replaced;
DROP VIEW open_proposal;

CREATE TABLE proposal_replaced_33 (
  rule_id TEXT PRIMARY KEY REFERENCES rule(id),
  version INTEGER NOT NULL CHECK (version >= 1),
  by_rule_id TEXT REFERENCES rule(id) CHECK (by_rule_id IS NULL OR by_rule_id <> rule_id),
  cause TEXT NOT NULL CHECK (cause IN ('expired','source-version')),
  source_version INTEGER CHECK (source_version >= 2),
  replaced_at TEXT NOT NULL CHECK (replaced_at GLOB '????-??-??T??:??:??*Z'),
  CHECK ((cause = 'source-version') = (source_version IS NOT NULL)),
  CHECK (cause = 'source-version' OR by_rule_id IS NOT NULL));
INSERT INTO proposal_replaced_33 (rule_id, version, by_rule_id, cause, source_version, replaced_at)
  SELECT rule_id, version, by_rule_id, 'expired', NULL, replaced_at FROM proposal_replaced;
DROP TABLE proposal_replaced;
ALTER TABLE proposal_replaced_33 RENAME TO proposal_replaced;

CREATE VIEW open_proposal AS SELECT c.* FROM current_version c
  WHERE c.status = 'proposed'
    AND NOT EXISTS (SELECT 1 FROM proposal_replaced x WHERE x.rule_id = c.rule_id)
    AND NOT EXISTS (SELECT 1 FROM proposal_expiry e WHERE e.rule_id = c.rule_id AND e.version = c.version
                    AND NOT EXISTS (SELECT 1 FROM proposal_restore p WHERE p.expiry_seq = e.seq));

CREATE TRIGGER proposal_expiry_open BEFORE INSERT ON proposal_expiry
WHEN NOT EXISTS (SELECT 1 FROM open_proposal o WHERE o.rule_id = NEW.rule_id AND o.version = NEW.version)
BEGIN SELECT RAISE(ABORT, 'proposal-not-open'); END;
CREATE TRIGGER proposal_restore_not_replaced BEFORE INSERT ON proposal_restore
WHEN EXISTS (SELECT 1 FROM proposal_expiry e JOIN proposal_replaced x ON x.rule_id = e.rule_id WHERE e.seq = NEW.expiry_seq)
BEGIN SELECT RAISE(ABORT, 'proposal-replaced'); END;
CREATE TRIGGER proposal_replaced_expired BEFORE INSERT ON proposal_replaced
WHEN NEW.cause = 'expired' AND NOT EXISTS (SELECT 1 FROM expired_proposal x WHERE x.rule_id = NEW.rule_id AND x.version = NEW.version)
BEGIN SELECT RAISE(ABORT, 'proposal-not-expired'); END;
CREATE TRIGGER proposal_replaced_source_version BEFORE INSERT ON proposal_replaced
WHEN NEW.cause = 'source-version' AND NOT (
  EXISTS (SELECT 1 FROM current_version c WHERE c.rule_id = NEW.rule_id AND c.version = NEW.version AND c.status = 'proposed')
  AND EXISTS (SELECT 1 FROM rule_source_check k WHERE k.rule_id = NEW.rule_id AND k.outcome = 'proposed' AND k.source_version < NEW.source_version))
BEGIN SELECT RAISE(ABORT, 'proposal-not-outdated'); END;
CREATE TRIGGER proposal_replaced_no_update BEFORE UPDATE ON proposal_replaced BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER proposal_replaced_no_delete BEFORE DELETE ON proposal_replaced BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
