import type { MandatoryException } from "../config/approval.js";
import type { Db } from "../db/connection.js";
import { RULE_NOT_REDACTED } from "../domain/redacted.js";
import { VALUE_ORDER } from "../domain/value-order.js";

/**
 * "Confirm, next" and "Reject, next" (P3, D394): the open proposals of one scope whose current version is held by
 * `exception:<e>`, in the order by value (D395). The decision route reads it before and after a decision, so the next
 * proposal follows the decided one and is always one of the same scope.
 */
export function groupQueue(db: Db, exception: MandatoryException): string[] {
  const rows = db
    .prepare(
      `SELECT r.id FROM rule r JOIN open_proposal c ON c.rule_id = r.id
         JOIN classification k ON k.rule_id = c.rule_id AND k.version = c.version
       WHERE k.basis = ? AND ${RULE_NOT_REDACTED} ORDER BY ${VALUE_ORDER}`,
    )
    .all(`exception:${exception}`) as { id: string }[];
  return rows.map((row) => row.id);
}

/** The first proposal after `decided` in `before` that is still open in the group, else `null`. */
export function nextOfGroup(db: Db, exception: MandatoryException, before: readonly string[], decided: string): string | null {
  const open = new Set(groupQueue(db, exception));
  return before.slice(before.indexOf(decided) + 1).find((id) => open.has(id)) ?? null;
}
