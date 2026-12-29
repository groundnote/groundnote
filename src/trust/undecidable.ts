import type { Db } from "../db/connection.js";

/*
 * Which statements a decision can still change, as the asks read it: their pages, the front end's list, the answer and the
 * limits of `asks.ts`. Here and not in `src/approval/**`, since `src/trust/**` loads neither that nor `src/decision/**`
 * (invariant 17.1.2) and one SQL expression answers for all of them.
 */

/**
 * Why nobody can decide the statement any more (S3 of V3a-1), so the ask can only be dismissed: redacted, superseded,
 * rejected, or a proposal replaced (D393, D410) by its successor (`by`) after it expired or by a newer source version.
 */
export type Undecidable =
  | { cause: "redacted" | "superseded" | "rejected" }
  | { cause: "expired" | "source-version"; by: string | null; sourceVersion: number | null }
  | { cause: "corroborated"; by: string; sourceVersion: null };

/** The cause for a row `c` of `current_version`; NULL while a decision still has something to decide. */
const CAUSE = `CASE
  WHEN EXISTS (SELECT 1 FROM redaction r WHERE r.target IN ('rule/' || c.rule_id, 'source/' || c.source_id)) THEN 'redacted'
  WHEN c.status IN ('superseded', 'rejected') THEN c.status
  ELSE (SELECT x.cause FROM proposal_replaced x WHERE x.rule_id = c.rule_id) END`;

/** For a query over `trust_ask a`: joins the current version as `c` and leaves out what {@link undecidableOf} names. */
export const DECIDABLE_ASK = `JOIN current_version c ON c.rule_id = a.rule_id AND ${CAUSE} IS NULL`;

export function undecidableOf(db: Db, ruleId: string): Undecidable | null {
  const row = db
    .prepare(
      `SELECT ${CAUSE} AS cause, x.by_rule_id AS by, x.source_version AS sourceVersion
         FROM current_version c LEFT JOIN proposal_replaced x ON x.rule_id = c.rule_id WHERE c.rule_id = ?`,
    )
    .get(ruleId) as { cause: Undecidable["cause"] | null; by: string | null; sourceVersion: number | null } | undefined;
  if (row === undefined) throw new Error(`${ruleId} has no current version`);
  switch (row.cause) {
    case null:
      return null;
    case "redacted":
    case "superseded":
    case "rejected":
      return { cause: row.cause };
    case "corroborated":
      if (row.by === null) throw new Error(`${ruleId} is corroborated by nothing`);
      return { cause: row.cause, by: row.by, sourceVersion: null };
    case "expired":
    case "source-version":
      return { cause: row.cause, by: row.by, sourceVersion: row.sourceVersion };
  }
}
