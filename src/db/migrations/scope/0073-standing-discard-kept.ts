import type { Migration } from "../../migrate.js";

/**
 * What the standing discard policy never rejects (docs/approval-modes.md §17.8 point 3, D480), checked again in the
 * writing transaction, so a fault of the matcher after the attestation cannot reject in the person's name what the person
 * asked about, decided or still waits on: before the reserved reason `discard-policy:standing-*` lands in `decision`,
 * while `proposal_wait` still holds (the `reject` of `decide()` deletes the wait right after). Before 0073 only the writer
 * read these (security review of S1, #555).
 *
 * The journal row's `discarded_at` is the decision's `decided_at`, which the shared daily limit counts by. A confirmed
 * original must be valid about the day (finding Q-05269962: D481 reads only the rules valid today). The scope file knows
 * no zone, so the trigger reads the zone day within one day of the UTC day and refuses only an original no zone day holds;
 * the exact day is the predicate's (`duplicate-original.ts`, `VALID_ON`). `valid_until` is not read: a confirmed version
 * never has one (CHECK of scope 0001, `valid_until` only with `superseded`).
 *
 * Not readable here: whether `volume` is the first exception. The classification under the current ruleset is computed
 * when the policy reads a proposal and is never stored for a held one (way B of #404, D464), so the writer alone checks it.
 *
 * The index on `proposal_replaced.by_rule_id` lets `isDiscardOriginal` walk back from one proposal instead of reading the
 * whole view `discard_original` at each call.
 */
export const migration: Migration = {
  version: 73,
  sql: `
-- A person asked about the proposal or dismissed an ask, or about one it took the place of (proposal_replaced, the chain
-- forward; P-10575). A view, since a trigger body takes no WITH clause.
CREATE VIEW discard_person_asked AS WITH RECURSIVE asked(rule_id) AS (
  SELECT rule_id FROM trust_ask WHERE asked_by GLOB 'person:*' OR outcome = 'dismissed'
  UNION SELECT x.by_rule_id FROM proposal_replaced x JOIN asked a ON x.rule_id = a.rule_id WHERE x.by_rule_id IS NOT NULL)
  SELECT rule_id FROM asked;
CREATE TRIGGER decision_standing_discard_kept BEFORE INSERT ON decision WHEN NEW.reason GLOB 'discard-policy:standing-*' BEGIN
  SELECT RAISE(ABORT, 'person-ask') WHERE NEW.rule_id IN (SELECT rule_id FROM discard_person_asked);
  SELECT RAISE(ABORT, 'decided') WHERE EXISTS (SELECT 1 FROM decision d WHERE d.rule_id = NEW.rule_id)
    OR EXISTS (SELECT 1 FROM rule_version v WHERE v.rule_id = NEW.rule_id AND v.version < NEW.new_version AND v.status <> 'proposed');
  SELECT RAISE(ABORT, 'waiting') WHERE EXISTS (SELECT 1 FROM proposal_wait w WHERE w.rule_id = NEW.rule_id);
  SELECT RAISE(ABORT, 'supersedes') WHERE EXISTS (SELECT 1 FROM rule_version v WHERE v.rule_id = NEW.rule_id AND v.version = NEW.version AND v.supersedes IS NOT NULL);
  SELECT RAISE(ABORT, 'commitment-due') WHERE EXISTS (SELECT 1 FROM rule_version v WHERE v.rule_id = NEW.rule_id AND v.version = NEW.version
    AND v.kind = 'commitment' AND json_valid(v.details) AND json_type(v.details, '$.due') = 'text' AND json_extract(v.details, '$.due') <> 'none');
END;

CREATE TRIGGER standing_discard_rejection_at BEFORE INSERT ON standing_discard_rejection BEGIN
  SELECT RAISE(ABORT, 'discarded-at') WHERE NOT EXISTS (SELECT 1 FROM decision d WHERE d.id = NEW.decision_id AND d.decided_at = NEW.discarded_at);
  SELECT RAISE(ABORT, 'original-gone') WHERE NEW.hit = 'duplicate' AND EXISTS (SELECT 1 FROM current_version o
    WHERE o.rule_id = NEW.original_rule_id AND o.status = 'confirmed'
      AND NOT (o.valid_from <= date(NEW.discarded_at, '+1 day') AND (o.expires_on IS NULL OR o.expires_on >= date(NEW.discarded_at, '-1 day'))));
END;

CREATE INDEX proposal_replaced_by ON proposal_replaced (by_rule_id);
`,
};
