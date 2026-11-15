import type { Migration } from "../../migrate.js";

/**
 * A move request on a redacted entity leaves the list and is no longer decided (docs/redaction.md §2).
 * `decideMoveRequest` refused every decision on it since 0007, apply and decline, but `move_request_update_guard` still
 * let a decision through, so a write that bypassed the module could mark such a request applied or declined (0006
 * already kept the entity itself from moving). The guard comes back as the generator's literal with one more condition
 * on the decision: no redaction may name `entity_id`. Every other rule stays as it was, that of 0049 on a redacted
 * `to_parent` and the words of a decision on a redacted end included; the redaction's own rewrite of the row keeps
 * its status and is not a decision.
 */
export const migration: Migration = {
  version: 50,
  sql: `
DROP TRIGGER move_request_update_guard;
CREATE TRIGGER move_request_update_guard BEFORE UPDATE ON move_request WHEN NOT (NEW.seq IS OLD.seq AND NEW.id IS OLD.id AND NEW.entity_id IS OLD.entity_id AND NEW.base_version IS OLD.base_version AND NEW.from_parent IS OLD.from_parent AND NEW.to_parent IS OLD.to_parent AND NEW.subtree_size IS OLD.subtree_size AND NEW.holds_below IS OLD.holds_below AND NEW.channel IS OLD.channel AND NEW.requested_by IS OLD.requested_by AND NEW.requested_at IS OLD.requested_at AND ((OLD.status = 'open' AND NEW.status <> 'open' AND NEW.reason IS OLD.reason AND (NEW.decision_reason IS NULL OR NEW.decision_reason = '[redacted, see tombstone]' OR NOT EXISTS (SELECT 1 FROM redaction WHERE (target = 'entity/' || NEW.entity_id OR target = 'entity/' || NEW.from_parent OR target = 'entity/' || NEW.to_parent))) AND (NEW.status IS 'declined' OR NOT EXISTS (SELECT 1 FROM redaction WHERE target = 'entity/' || NEW.to_parent)) AND NOT EXISTS (SELECT 1 FROM redaction WHERE target = 'entity/' || NEW.entity_id)) OR (NEW.status IS OLD.status AND NEW.decided_by IS OLD.decided_by AND NEW.decided_by_identity IS OLD.decided_by_identity AND NEW.decided_at IS OLD.decided_at AND NEW.new_version IS OLD.new_version AND EXISTS (SELECT 1 FROM redaction_open WHERE (target = 'entity/' || OLD.entity_id OR target = 'entity/' || OLD.from_parent OR target = 'entity/' || OLD.to_parent)) AND NEW.reason IS '[redacted, see tombstone]' AND NEW.decision_reason IS (CASE WHEN OLD.decision_reason IS NULL THEN NULL ELSE '[redacted, see tombstone]' END)))) BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
