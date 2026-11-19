import type { Db } from "../../connection.js";
import type { Migration } from "../../migrate.js";
import { replaceOnce } from "./0008-feeders.js";

/** The clause of `rule_version_transition` that admits a `proposed` version after the first (0008). */
const REFRESH_ONLY = "NOT (NEW.reason GLOB 'source-refresh:*' AND NEW.changed_by GLOB 'feeder-refresh@*'";
const REFRESH_OR_TRUST = "NOT (((NEW.reason = 'trust-refresh:reclassify' AND NEW.changed_by GLOB 'policy@*') OR (NEW.reason GLOB 'source-refresh:*' AND NEW.changed_by GLOB 'feeder-refresh@*'))";

/** `rule_version_transition` with the trust follow-up's own mark beside the source refresh's, patched as 0008 wrote it. */
function ruleTransition(db: Db): string {
  const stored = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'rule_version_transition'").get() as { sql: string } | undefined)?.sql;
  if (stored === undefined) throw new Error("0062: trigger rule_version_transition is not in sqlite_master");
  return `DROP TRIGGER rule_version_transition;\n${replaceOnce(stored, REFRESH_ONLY, REFRESH_OR_TRUST, "proposed clause of rule_version_transition")};`;
}

/**
 * The trust follow-up (architecture.md §17.5, E-008 V7c). `classification` holds one row per version, so a ground that
 * holds later classifies a version of its own: `trust-refresh:reclassify`, written by the policy (`policy@<ruleset>`),
 * a `proposed` copy of a `proposed` version with nothing changed, which `rule_version_trust_refresh` checks column by
 * column. `quote_supported` keeps the quote-support judge's `supported` for a waiting proposal, which the follow-up runs
 * without (V7b, option A): it holds for the source version whose window the judge saw, and is written only when that
 * window showed the own text alone. Ids and a time only, no text; append-only.
 */
export const migration: Migration = {
  version: 62,
  build: ruleTransition,
  sql: `
CREATE TRIGGER rule_version_trust_refresh BEFORE INSERT ON rule_version WHEN NEW.reason = 'trust-refresh:reclassify' BEGIN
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

CREATE TABLE quote_supported (
  rule_id TEXT NOT NULL,
  rule_version INTEGER NOT NULL CHECK (rule_version >= 1),
  source_version INTEGER NOT NULL CHECK (source_version >= 1),
  judged_at TEXT NOT NULL CHECK (judged_at GLOB '????-??-??T??:??:??*Z'),
  PRIMARY KEY (rule_id, rule_version),
  FOREIGN KEY (rule_id, rule_version) REFERENCES rule_version(rule_id, version)) WITHOUT ROWID;
CREATE TRIGGER quote_supported_no_update BEFORE UPDATE ON quote_supported BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER quote_supported_no_delete BEFORE DELETE ON quote_supported BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
