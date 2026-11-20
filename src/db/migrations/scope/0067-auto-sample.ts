import type { Migration } from "../../migrate.js";

/**
 * The weekly sample of adoptions without a person and its brake (docs/approval-modes.md §2 row 4b, D458).
 *
 * `auto_sample` keeps one row per zone week whose adoptions were drawn from (`UNIQUE(week)`, so a repeated tick is a
 * no-op; a week without adoptions stores `population = 0`), `auto_sample_item` the adoptions drawn: the confirmed
 * version and its `auto` decision. `sample_brake_release` keeps a person's release of an engaged brake; its `reason` is
 * the operator's own text, secret-scanned before. The verdict of an item is read from the decisions, never stored
 * (architecture.md §17.1 invariant 1). Append-only; single writer `src/decision/policy/sample.ts`.
 */
export const migration: Migration = {
  version: 67,
  sql: `
CREATE TABLE auto_sample (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  week TEXT NOT NULL UNIQUE CHECK (week GLOB '[0-9][0-9][0-9][0-9]-W[0-9][0-9]'),
  drawn_at TEXT NOT NULL CHECK (drawn_at GLOB '????-??-??T??:??:??*Z'),
  population INTEGER NOT NULL CHECK (population >= 0),
  size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 50));
CREATE TRIGGER auto_sample_no_update BEFORE UPDATE ON auto_sample BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER auto_sample_no_delete BEFORE DELETE ON auto_sample BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TABLE auto_sample_item (
  sample_id INTEGER NOT NULL REFERENCES auto_sample(id),
  rule_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  decision_id INTEGER NOT NULL REFERENCES decision(id),
  PRIMARY KEY (sample_id, rule_id),
  FOREIGN KEY (rule_id, version) REFERENCES rule_version(rule_id, version));
CREATE INDEX auto_sample_item_rule ON auto_sample_item (rule_id);
CREATE TRIGGER auto_sample_item_auto BEFORE INSERT ON auto_sample_item BEGIN
  SELECT RAISE(ABORT, 'not-an-auto-adoption') WHERE NOT EXISTS (SELECT 1 FROM decision d
    WHERE d.id = NEW.decision_id AND d.rule_id = NEW.rule_id AND d.new_version = NEW.version AND d.origin = 'auto' AND d.kind = 'confirm');
  SELECT RAISE(ABORT, 'sample-full') WHERE (SELECT count(*) FROM auto_sample_item i WHERE i.sample_id = NEW.sample_id)
    >= (SELECT min(s.size, s.population) FROM auto_sample s WHERE s.id = NEW.sample_id);
END;
CREATE TRIGGER auto_sample_item_no_update BEFORE UPDATE ON auto_sample_item BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER auto_sample_item_no_delete BEFORE DELETE ON auto_sample_item BEGIN SELECT RAISE(ABORT, 'append-only'); END;

-- Every verdict and the brake read the first decision on a rule after an id (#409 R8).
CREATE INDEX decision_rule_id ON decision (rule_id, id);

CREATE TABLE sample_brake_release (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  released_at TEXT NOT NULL CHECK (released_at GLOB '????-??-??T??:??:??*Z'),
  released_by TEXT NOT NULL CHECK (released_by GLOB 'person:*'),
  released_by_identity TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 1000));
CREATE TRIGGER sample_brake_release_no_update BEFORE UPDATE ON sample_brake_release BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sample_brake_release_no_delete BEFORE DELETE ON sample_brake_release BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
