/*
 * The order of open proposals by value (D395), shared by every queue a person or an agent reads: the
 * groups of the exceptions page, "Other open proposals", `/approval`, `open_proposals` and the next
 * proposal of a group. Read only. It lives here and not in src/approval/, because src/domain/proposals.ts
 * is reached from src/decision/policy/**, whose closure stays out of the approval channel (AT1b).
 */

/** The due day (`YYYY-MM-DD`, sorts as text) of a commitment that has one, else NULL. */
const DUE = "CASE WHEN c.kind = 'commitment' AND json_extract(c.details, '$.due') <> 'none' THEN json_extract(c.details, '$.due') END";

/**
 * The one definition of a contradiction (D395), for a version row under `alias` (`current_version` or
 * `open_proposal`): the version supersedes a rule, whatever its classification says (also after a
 * `classifier-error`), or the classification of that version names the exception `contradiction`. The order by value
 * ranks it high, and the expiry never lets it go (D393).
 */
export function isContradiction(alias: string): string {
  return `(${alias}.supersedes IS NOT NULL OR EXISTS (SELECT 1 FROM classification ck, json_each(ck.exceptions) ce
    WHERE ck.rule_id = ${alias}.rule_id AND ck.version = ${alias}.version AND ce.value = 'contradiction'))`;
}

/**
 * The rank of an open proposal, for `FROM rule r JOIN current_version c`:
 * 0 a commitment with a due date, 1 a contradiction (`isContradiction`), 2 `rule` and `resolution`, 3 `fact`,
 * `question` and a commitment without a due date, 4 the rest (`note`, `trait`, `event`).
 */
const VALUE_RANK = `CASE
  WHEN ${DUE} IS NOT NULL THEN 0
  WHEN ${isContradiction("c")} THEN 1
  WHEN c.kind IN ('rule','resolution') THEN 2
  WHEN c.kind IN ('fact','question','commitment') THEN 3
  ELSE 4 END`;

/** `ORDER BY` terms for `FROM rule r JOIN current_version c`: by rank, a due day soonest first, then oldest first (`r.seq`). */
export const VALUE_ORDER = `${VALUE_RANK}, ${DUE}, r.seq`;
