import type { Db } from "../../db/connection.js";
import { parseRuleRef } from "../../domain/ids.js";
import type { Fraction } from "../suites.js";

/**
 * The lagged verdicts of the use watch (architecture.md §17.8, V5): the unconfirmed or disputed heads one run showed,
 * judged by a person since. Wrong is only a person's verdict: a confirmation (also on use, through an ask) or a review
 * is right, a rejection or revocation wrong. A model's or the case author's view never counts.
 */

export interface UseVerdicts {
  /** Of the judged heads, those a person rejected or revoked. */
  unconfirmed_wrong: Fraction;
  /** Heads without a person's verdict, a ref gone by re-extraction or redaction included. */
  unconfirmed_unjudged: number;
}

const RIGHT = new Set(["confirm", "review"]);

/**
 * The newest person decision on the statement at or after the version that was shown. An older decision cannot be the
 * verdict: the head was shown unconfirmed, so no person had confirmed that version yet. A rejection a discard policy
 * wrote (D465, the standing one D480) judged nothing: it cleared held proposals unread, so it is no verdict (#432).
 */
function verdictOf(db: Db, id: string, version: number): string | null {
  const row = db
    .prepare(
      `SELECT kind FROM decision WHERE rule_id = ? AND version >= ? AND origin = 'grant' AND decided_by GLOB 'person:*'
          AND kind IN ('confirm', 'review', 'reject', 'revoke')
          AND NOT EXISTS (SELECT 1 FROM discard_policy_rejection j WHERE j.decision_id = decision.id)
          AND NOT EXISTS (SELECT 1 FROM standing_discard_rejection j WHERE j.decision_id = decision.id) ORDER BY id DESC LIMIT 1`,
    )
    .get(id, version) as { kind: string } | undefined;
  return row?.kind ?? null;
}

/** Reads the verdicts on `refs` (the previous run's `unconfirmed_refs`) from the copy this run measures. */
export function judgeShown(db: Db, refs: readonly string[]): UseVerdicts {
  const out: UseVerdicts = { unconfirmed_wrong: { numerator: 0, denominator: 0 }, unconfirmed_unjudged: 0 };
  const exists = db.prepare("SELECT 1 FROM rule_version WHERE rule_id = ? AND version = ?").pluck();
  for (const ref of refs) {
    const shown = parseRuleRef(ref);
    const version = shown?.version ?? null;
    const verdict = shown === null || version === null || exists.get(shown.id, version) === undefined ? null : verdictOf(db, shown.id, version);
    if (verdict === null) {
      out.unconfirmed_unjudged += 1;
      continue;
    }
    out.unconfirmed_wrong.denominator += 1;
    if (!RIGHT.has(verdict)) out.unconfirmed_wrong.numerator += 1;
  }
  return out;
}
