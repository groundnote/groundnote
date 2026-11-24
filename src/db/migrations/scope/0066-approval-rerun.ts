import type { Db } from "../../connection.js";
import type { Migration } from "../../migrate.js";
import { replaceOnce } from "./0008-feeders.js";

/** The clause of `rule_version_transition` that admits a `proposed` version after the first, as 0062 left it. */
const REFRESH_OR_TRUST = "NOT (((NEW.reason = 'trust-refresh:reclassify' AND NEW.changed_by GLOB 'policy@*') OR (NEW.reason GLOB 'source-refresh:*' AND NEW.changed_by GLOB 'feeder-refresh@*'))";
const REFRESH_TRUST_OR_RERUN =
  "NOT (((NEW.reason IN ('trust-refresh:reclassify', 'policy-rerun:reclassify') AND NEW.changed_by GLOB 'policy@*') OR (NEW.reason GLOB 'source-refresh:*' AND NEW.changed_by GLOB 'feeder-refresh@*'))";

/** `rule_version_transition` with the approval rerun's mark beside the trust follow-up's, patched as 0062 wrote it. */
function ruleTransition(db: Db): string {
  const stored = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'rule_version_transition'").get() as { sql: string } | undefined)?.sql;
  if (stored === undefined) throw new Error("0066: trigger rule_version_transition is not in sqlite_master");
  return `DROP TRIGGER rule_version_transition;\n${replaceOnce(stored, REFRESH_OR_TRUST, REFRESH_TRUST_OR_RERUN, "proposed clause of rule_version_transition")};`;
}

/**
 * The approval rerun (docs/approval-modes.md §2, third exception, D455): an open proposal that was never decided is
 * classified again at its current version under the scope's current settings. Like the trust follow-up (0062) its verdict
 * gets a version of its own: `policy-rerun:reclassify`, written by the policy (`policy@<ruleset>`), a `proposed` copy of
 * a `proposed` version with nothing changed, which `rule_version_policy_rerun` checks column by column.
 *
 * `approval_rerun` keeps one row per run that stored something (a dry run stores nothing), `approval_rerun_adoption`
 * the adoptions of a run: the confirmed version `adopt()` wrote and its decision. Ids, an enum, a seq and a time, no
 * text; append-only; single writer `src/decision/policy/approval-rerun.ts`. An adoption row names an `auto` `confirm`
 * of the rerun's own copy (`policy-rerun:reclassify`), never another adoption.
 */
export const migration: Migration = {
  version: 66,
  build: ruleTransition,
  sql: `
CREATE TRIGGER rule_version_policy_rerun BEFORE INSERT ON rule_version WHEN NEW.reason = 'policy-rerun:reclassify' BEGIN
  SELECT RAISE(ABORT, 'invalid-transition') WHERE NEW.changed_by NOT GLOB 'policy@*' OR NEW.status <> 'proposed'
    OR NEW.valid_until IS NOT NULL OR NEW.superseded_by IS NOT NULL;
  SELECT RAISE(ABORT, 'refresh-changed-content') WHERE NOT EXISTS (SELECT 1 FROM rule_version p
    WHERE p.rule_id = NEW.rule_id AND p.version = NEW.version - 1 AND p.status = 'proposed'
      AND NEW.kind IS p.kind AND NEW.statement IS p.statement AND NEW.source_id IS p.source_id
      AND NEW.quote IS p.quote AND NEW.timestamp_s IS p.timestamp_s AND NEW.source_link IS p.source_link
      AND NEW.said_at IS p.said_at AND NEW.speaker IS p.speaker AND NEW.relations IS p.relations AND NEW.keywords IS p.keywords
      AND NEW.valid_from IS p.valid_from AND NEW.expires_on IS p.expires_on AND NEW.supersedes IS p.supersedes
      AND NEW.details IS p.details AND NEW.reading IS p.reading);
END;

CREATE TABLE approval_rerun (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL CHECK (started_at GLOB '????-??-??T??:??:??*Z'),
  started_by TEXT NOT NULL CHECK (started_by IN ('ops', 'tick')),
  after_seq INTEGER NOT NULL CHECK (after_seq >= 0),
  mode TEXT NOT NULL CHECK (mode IN ('autonomous', 'classified', 'manual')),
  ruleset TEXT NOT NULL CHECK (ruleset GLOB 'r[1-9]*'));
CREATE TRIGGER approval_rerun_no_update BEFORE UPDATE ON approval_rerun BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER approval_rerun_no_delete BEFORE DELETE ON approval_rerun BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TABLE approval_rerun_adoption (
  decision_id INTEGER PRIMARY KEY REFERENCES decision(id),
  run_id INTEGER NOT NULL REFERENCES approval_rerun(id),
  rule_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  FOREIGN KEY (rule_id, version) REFERENCES rule_version(rule_id, version));
CREATE INDEX approval_rerun_adoption_run ON approval_rerun_adoption (run_id);
CREATE TRIGGER approval_rerun_adoption_auto BEFORE INSERT ON approval_rerun_adoption BEGIN
  SELECT RAISE(ABORT, 'not-an-auto-adoption') WHERE NOT EXISTS (SELECT 1 FROM decision d
    JOIN rule_version c ON c.rule_id = d.rule_id AND c.version = d.version
    WHERE d.id = NEW.decision_id AND d.rule_id = NEW.rule_id AND d.new_version = NEW.version AND d.origin = 'auto' AND d.kind = 'confirm'
      AND c.reason = 'policy-rerun:reclassify');
END;
CREATE TRIGGER approval_rerun_adoption_no_update BEFORE UPDATE ON approval_rerun_adoption BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER approval_rerun_adoption_no_delete BEFORE DELETE ON approval_rerun_adoption BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
