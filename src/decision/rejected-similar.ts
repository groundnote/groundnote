import type { Db } from "../db/connection.js";
import { ruleRef } from "../domain/ids.js";
import { duplicateMatch } from "../search/duplicates.js";
import type { SearchSettings } from "../search/search.js";

export const MAX_REJECTED_SIMILAR = 3;

export interface RejectedSimilar {
  ref: string;
  statement: string;
  reason: string;
}

interface RejectedRow {
  rule_id: string;
  version: number;
  statement: string;
  reason: string;
}

/**
 * "Previously rejected similar" for the approval page (D17): the rejected rules of the scope whose
 * indexed text matches the statement and keywords of a rule, best first. Reads `rejected_fts`,
 * which only `src/decision/` writes and only the approval channel reaches.
 */
export function rejectedSimilar(
  db: Db,
  rule: { id: string; statement: string; keywords: readonly string[] },
  settings: Pick<SearchSettings, "synonyms" | "languages">,
  limit: number = MAX_REJECTED_SIMILAR,
): RejectedSimilar[] {
  const match = duplicateMatch(rule, settings);
  if (match === null) return [];
  const rows = db
    .prepare(
      `SELECT c.rule_id, c.version, c.statement, c.reason
       FROM rejected_fts JOIN rule r ON r.seq = rejected_fts.rowid JOIN current_version c ON c.rule_id = r.id
       WHERE rejected_fts MATCH ? AND c.status = 'rejected' AND r.id <> ?
       ORDER BY bm25(rejected_fts, 4.0, 3.0, 2.0, 1.0), r.seq LIMIT ?`,
    )
    .all(match, rule.id, limit) as RejectedRow[];
  return rows.map((row) => ({ ref: ruleRef(row.rule_id, row.version), statement: row.statement, reason: row.reason }));
}
