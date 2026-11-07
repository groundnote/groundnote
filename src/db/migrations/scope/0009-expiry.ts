import type { Migration } from "../../migrate.js";

/**
 * The last day a promise or a rule holds (architecture §15.4a, D136). A column of its own, because
 * `valid_until` is tied to status `superseded` by a CHECK, and an expired promise is replaced by nothing.
 * It is a frame column of the redaction registry, and ADD COLUMN reaches no trigger text, so the guard
 * `rule_version_redaction_only` comes back as the generator's literal (docs/redaction.md §3.6), and
 * `rule_version_source_refresh` learns that a follow-up keeps the date.
 */
export const migration: Migration = {
  version: 9,
  sql: `
ALTER TABLE rule_version ADD COLUMN expires_on TEXT
  CHECK (expires_on IS NULL OR expires_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]');

DROP TRIGGER rule_version_redaction_only;
CREATE TRIGGER rule_version_redaction_only BEFORE UPDATE ON rule_version WHEN NOT (NEW.rule_id IS OLD.rule_id AND NEW.version IS OLD.version AND NEW.kind IS OLD.kind AND NEW.source_id IS OLD.source_id AND NEW.timestamp_s IS OLD.timestamp_s AND NEW.said_at IS OLD.said_at AND NEW.valid_from IS OLD.valid_from AND NEW.valid_until IS OLD.valid_until AND NEW.supersedes IS OLD.supersedes AND NEW.superseded_by IS OLD.superseded_by AND NEW.status IS OLD.status AND NEW.changed_by IS OLD.changed_by AND NEW.changed_at IS OLD.changed_at AND NEW.expires_on IS OLD.expires_on AND ((EXISTS (SELECT 1 FROM redaction_open WHERE target = 'rule/' || OLD.rule_id) AND NEW.statement IS '[redacted, see tombstone]' AND NEW.quote IS '[redacted, see tombstone]' AND NEW.source_link IS NULL AND NEW.speaker IS NULL AND NEW.relations IS '[]' AND NEW.keywords IS '[]' AND NEW.reason IS '[redacted, see tombstone]') OR (EXISTS (SELECT 1 FROM redaction_open WHERE target = 'source/' || OLD.source_id) AND NEW.statement IS OLD.statement AND NEW.relations IS OLD.relations AND NEW.keywords IS OLD.keywords AND NEW.reason IS OLD.reason AND NEW.quote IS '[redacted, see tombstone]' AND NEW.source_link IS NULL AND NEW.speaker IS NULL))) BEGIN SELECT RAISE(ABORT, 'append-only'); END;

DROP TRIGGER rule_version_source_refresh;
CREATE TRIGGER rule_version_source_refresh BEFORE INSERT ON rule_version WHEN NEW.changed_by GLOB 'feeder-refresh@*' BEGIN
  SELECT RAISE(ABORT, 'invalid-transition') WHERE NEW.reason NOT GLOB 'source-refresh:*'
    OR NEW.status NOT IN ('confirmed','proposed') OR NEW.valid_until IS NOT NULL OR NEW.superseded_by IS NOT NULL;
  SELECT RAISE(ABORT, 'refresh-changed-content') WHERE NOT EXISTS (SELECT 1 FROM rule_version p
    WHERE p.rule_id = NEW.rule_id AND p.version = NEW.version - 1
      AND NEW.kind IS p.kind AND NEW.statement IS p.statement AND NEW.source_id IS p.source_id
      AND NEW.quote IS p.quote AND NEW.timestamp_s IS p.timestamp_s AND NEW.source_link IS p.source_link
      AND NEW.said_at IS p.said_at AND NEW.relations IS p.relations AND NEW.keywords IS p.keywords
      AND NEW.valid_from IS p.valid_from AND NEW.expires_on IS p.expires_on AND NEW.supersedes IS p.supersedes
      AND (
           (p.status = NEW.status AND p.status IN ('confirmed','proposed')
            AND NEW.speaker IS NOT p.speaker AND NEW.reason = 'source-refresh:speaker')
        OR (p.status = 'proposed' AND NEW.status = 'proposed' AND NEW.speaker IS p.speaker
            AND NEW.reason = 'source-refresh:reclassify')
        OR (p.status = 'confirmed' AND NEW.status = 'proposed' AND NEW.speaker IS p.speaker
            AND NEW.reason IN ('source-refresh:quote-lost','source-refresh:review','source-refresh:speaker-suspect'))));
END;
`,
};
