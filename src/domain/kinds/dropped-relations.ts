import type { Db } from "../../db/connection.js";

/*
 * What stays known of the relations a delivery left out of a statement for their kind (D501): their number, as the id
 * `relations-dropped:<n>` among the patterns of its classification (D502). Never the kind, which is the model's own text.
 * Without the relation nothing tells the statement from the same words about another customer, so it is never adopted
 * without a person and is no "same statement" (D437) of any other.
 */

const ID = "relations-dropped:";

export const isDroppedRelations = (pattern: string): boolean => pattern.startsWith(ID);

/** `patterns` with the id for `dropped`, in place of one it already has. */
export const withDroppedCount = (patterns: readonly string[], dropped: number): string[] => [...patterns.filter((pattern) => !isDroppedRelations(pattern)), `${ID}${String(dropped)}`];

/** For `FROM rule r`: leaves out a statement that lost a relation, whichever of its classifications says so. */
export const NO_RELATION_DROPPED = `NOT EXISTS (SELECT 1 FROM classification l WHERE l.rule_id = r.id AND l.patterns LIKE '%"${ID}%')`;

/** How many relations the statement lost, by any of its classifications: a later one may have been written without the id. */
export function relationsDropped(db: Db, ruleId: string): number {
  const stored = db.prepare(`SELECT patterns FROM classification WHERE rule_id = ? AND patterns LIKE '%"${ID}%'`).pluck().all(ruleId) as string[];
  const counts = stored.flatMap((row) => (JSON.parse(row) as string[]).filter(isDroppedRelations).map((pattern) => Number(pattern.slice(ID.length))));
  return Math.max(0, ...counts);
}
