import type { Db } from "../db/connection.js";

/** The successor of a replaced proposal: its id and current version, both null when none took its key over, and why. */
export interface Successor {
  id: string | null;
  version: number | null;
  /** `corroborated`: the successor is the statement the ground `two-sources` confirmed on this one (V9). */
  cause: "expired" | "source-version" | "corroborated";
}

/**
 * The replacement of a proposal (`proposal_replaced`, D393, D410) as the decision and the ask read it: the successor
 * that took its key over, where a decision or an ask goes instead, or none when a newer source version no longer said
 * it; undefined when the proposal was not replaced. A leaf, so `src/trust/asks.ts` and `src/decision/decide.ts` share it
 * without importing each other; the pages read cause and time through `replacedOf` (`src/domain/provenance.ts`).
 */
export function successorOf(db: Db, ruleId: string): Successor | undefined {
  return db
    .prepare("SELECT x.by_rule_id AS id, c.version, x.cause FROM proposal_replaced x LEFT JOIN current_version c ON c.rule_id = x.by_rule_id WHERE x.rule_id = ?")
    .get(ruleId) as Successor | undefined;
}
