import type { Migration } from "../../migrate.js";

/**
 * The guards of scope 0072 that keep an original (docs/approval-modes.md §17.8, D480) asked `NEW.rule_id IN (SELECT rule_id
 * FROM discard_original)`: the recursive view, read whole at every insert into `proposal_expiry`, `proposal_replaced`,
 * `discard_policy_rejection` and `standing_discard_rejection` (A-8857). Since S4 the intake writes such rows, so the cost
 * of every rejection ever written would land on an agent's request. 0074 walks back from the one row instead, over the
 * index `proposal_replaced_by` of 0073, as `isDiscardOriginal` does: a trigger body takes no WITH clause, so the walk is
 * unrolled {@link BACK_STEPS} steps deep, and a chain longer than that asks the view, so the answer equals the view's.
 */

/** Replacements walked back before the view decides; a chain of expiries and source versions rarely reaches it. */
export const BACK_STEPS = 4;

/**
 * Whether `id` is in `discard_original`: an original itself, or what took the place of one along `proposal_replaced`.
 * `root` is the id the view is asked for where the chain is longer than {@link BACK_STEPS}.
 */
export function heldBack(id: string, root = id, step = 0): string {
  const own = `EXISTS (SELECT 1 FROM standing_discard_rejection j${String(step)} WHERE j${String(step)}.original_rule_id = ${id})`;
  if (step === BACK_STEPS) {
    return `${own} OR (EXISTS (SELECT 1 FROM proposal_replaced y WHERE y.by_rule_id = ${id}) AND ${root} IN (SELECT rule_id FROM discard_original))`;
  }
  const x = `x${String(step + 1)}`;
  return `${own} OR EXISTS (SELECT 1 FROM proposal_replaced ${x} WHERE ${x}.by_rule_id = ${id} AND (${heldBack(`${x}.rule_id`, root, step + 1)}))`;
}

const HELD = `(${heldBack("NEW.rule_id")})`;

export const migration: Migration = {
  version: 74,
  sql: `
DROP TRIGGER standing_discard_rejection_decision;
CREATE TRIGGER standing_discard_rejection_decision BEFORE INSERT ON standing_discard_rejection BEGIN
  SELECT RAISE(ABORT, 'not-a-policy-rejection') WHERE NOT EXISTS (SELECT 1 FROM decision d
    JOIN rule_version n ON n.rule_id = d.rule_id AND n.version = d.new_version
    WHERE d.id = NEW.decision_id AND d.rule_id = NEW.rule_id AND d.new_version = NEW.version AND d.kind = 'reject'
      AND d.reason = 'discard-policy:standing-' || NEW.policy_id || ':' || NEW.hit AND n.status = 'rejected');
  SELECT RAISE(ABORT, 'policy-revoked') WHERE EXISTS (SELECT 1 FROM standing_discard_revocation v WHERE v.policy_id = NEW.policy_id);
  -- The original stands now: a confirmed rule, or an open proposal older than the duplicate; neither erased.
  SELECT RAISE(ABORT, 'original-gone') WHERE NEW.hit = 'duplicate' AND NOT EXISTS (SELECT 1 FROM current_version o JOIN rule ro ON ro.id = o.rule_id
    WHERE o.rule_id = NEW.original_rule_id AND o.rule_id <> NEW.rule_id
      AND o.kind = (SELECT n.kind FROM rule_version n WHERE n.rule_id = NEW.rule_id AND n.version = NEW.version)
      AND NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'rule/' || o.rule_id)
      AND (o.status = 'confirmed'
        OR (EXISTS (SELECT 1 FROM open_proposal q WHERE q.rule_id = o.rule_id) AND ro.seq < (SELECT seq FROM rule WHERE id = NEW.rule_id))));
  -- A proposal others were rejected behind carries their statement: it goes only behind a confirmed rule.
  SELECT RAISE(ABORT, 'is-original') WHERE ${HELD}
    AND (NEW.hit <> 'duplicate' OR NOT EXISTS (SELECT 1 FROM current_version o WHERE o.rule_id = NEW.original_rule_id AND o.status = 'confirmed'));
END;
DROP TRIGGER discard_policy_rejection_original;
CREATE TRIGGER discard_policy_rejection_original BEFORE INSERT ON discard_policy_rejection BEGIN
  SELECT RAISE(ABORT, 'is-original') WHERE ${HELD};
END;
DROP TRIGGER proposal_expiry_original;
CREATE TRIGGER proposal_expiry_original BEFORE INSERT ON proposal_expiry BEGIN
  SELECT RAISE(ABORT, 'is-original') WHERE ${HELD};
END;
DROP TRIGGER proposal_replaced_original;
CREATE TRIGGER proposal_replaced_original BEFORE INSERT ON proposal_replaced WHEN NEW.by_rule_id IS NULL BEGIN
  SELECT RAISE(ABORT, 'is-original') WHERE ${HELD};
END;
`,
};
