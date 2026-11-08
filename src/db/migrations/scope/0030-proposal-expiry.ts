import type { Migration } from "../../migrate.js";

/**
 * Expiry of untouched proposals (docs/approval-modes.md §7, D393): a state beside the version, not a new
 * `rule_version.status`. A row of `proposal_expiry` takes the current proposed version out of every queue; a row
 * of `proposal_restore` lifts it again, so expiring and restoring stay append-only and the clock starts anew from
 * the restore. Ids, times and the number of days only, no text; nothing deletes them, a redaction leaves the rows of
 * a redacted rule standing like `decision` (exported tables are append-only). `open_proposal` is what every queue
 * reads instead of `status = 'proposed'`; `expired_proposal` is the list of the page "Expired". A row of
 * `proposal_replaced` says that a new proposal of the same quote took the key of the expired one over: the expired
 * one stays listed, but counts no more towards the limit of its source, a refresh passes it over, and neither a
 * restore nor a decision reaches it again; one row per rule, written in the filing of the successor.
 */
export const migration: Migration = {
  version: 30,
  sql: `
CREATE TABLE proposal_expiry (
  seq INTEGER PRIMARY KEY,
  rule_id TEXT NOT NULL REFERENCES rule(id),
  version INTEGER NOT NULL CHECK (version >= 1),
  expired_at TEXT NOT NULL CHECK (expired_at GLOB '????-??-??T??:??:??*Z'),
  ttl_days INTEGER NOT NULL CHECK (ttl_days BETWEEN 1 AND 365));
CREATE INDEX proposal_expiry_rule ON proposal_expiry (rule_id, version);

CREATE TABLE proposal_restore (
  expiry_seq INTEGER PRIMARY KEY REFERENCES proposal_expiry(seq),
  restored_by TEXT NOT NULL CHECK (restored_by GLOB 'person:*'),
  restored_by_identity TEXT NOT NULL,
  restored_at TEXT NOT NULL CHECK (restored_at GLOB '????-??-??T??:??:??*Z'));

CREATE VIEW expired_proposal AS SELECT e.seq, e.rule_id, e.version, e.expired_at, e.ttl_days FROM proposal_expiry e
  JOIN current_version c ON c.rule_id = e.rule_id AND c.version = e.version AND c.status = 'proposed'
  WHERE NOT EXISTS (SELECT 1 FROM proposal_restore p WHERE p.expiry_seq = e.seq);
CREATE TABLE proposal_replaced (
  rule_id TEXT PRIMARY KEY REFERENCES rule(id),
  version INTEGER NOT NULL CHECK (version >= 1),
  by_rule_id TEXT NOT NULL REFERENCES rule(id) CHECK (by_rule_id <> rule_id),
  replaced_at TEXT NOT NULL CHECK (replaced_at GLOB '????-??-??T??:??:??*Z'));

CREATE VIEW open_proposal AS SELECT c.* FROM current_version c
  WHERE c.status = 'proposed'
    AND NOT EXISTS (SELECT 1 FROM proposal_replaced x WHERE x.rule_id = c.rule_id)
    AND NOT EXISTS (SELECT 1 FROM proposal_expiry e WHERE e.rule_id = c.rule_id AND e.version = c.version
                    AND NOT EXISTS (SELECT 1 FROM proposal_restore p WHERE p.expiry_seq = e.seq));

CREATE TRIGGER proposal_expiry_open BEFORE INSERT ON proposal_expiry
WHEN NOT EXISTS (SELECT 1 FROM open_proposal o WHERE o.rule_id = NEW.rule_id AND o.version = NEW.version)
BEGIN SELECT RAISE(ABORT, 'proposal-not-open'); END;
CREATE TRIGGER proposal_restore_expired BEFORE INSERT ON proposal_restore
WHEN NOT EXISTS (SELECT 1 FROM expired_proposal x WHERE x.seq = NEW.expiry_seq)
BEGIN SELECT RAISE(ABORT, 'proposal-not-expired'); END;
CREATE TRIGGER proposal_restore_not_replaced BEFORE INSERT ON proposal_restore
WHEN EXISTS (SELECT 1 FROM proposal_expiry e JOIN proposal_replaced x ON x.rule_id = e.rule_id WHERE e.seq = NEW.expiry_seq)
BEGIN SELECT RAISE(ABORT, 'proposal-replaced'); END;
CREATE TRIGGER proposal_replaced_expired BEFORE INSERT ON proposal_replaced
WHEN NOT EXISTS (SELECT 1 FROM expired_proposal x WHERE x.rule_id = NEW.rule_id AND x.version = NEW.version)
BEGIN SELECT RAISE(ABORT, 'proposal-not-expired'); END;
CREATE TRIGGER proposal_expiry_no_update BEFORE UPDATE ON proposal_expiry BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER proposal_restore_no_update BEFORE UPDATE ON proposal_restore BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER proposal_expiry_no_delete BEFORE DELETE ON proposal_expiry BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER proposal_restore_no_delete BEFORE DELETE ON proposal_restore BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER proposal_replaced_no_update BEFORE UPDATE ON proposal_replaced BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER proposal_replaced_no_delete BEFORE DELETE ON proposal_replaced BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
