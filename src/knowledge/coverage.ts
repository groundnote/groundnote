import type { Coverage } from "../contracts/output.js";

/** Key `memory.output`: the relevance a head must reach, per use (docs/memory.md §9). */
export interface RelevanceThresholds {
  relevance_conversation: number;
  relevance_proactive: number;
}

/**
 * Below these the JEV verdict lowers an answer (J1 of the evaluation, docs/memory/output.md). Fixed
 * text and fixed numbers: changing either is a re-measure, like the reranker's threshold.
 */
export const COVERAGE_NONE_BELOW = 0.2;
export const COVERAGE_PARTIAL_BELOW = 0.5;

export interface CoverageFacts {
  /**
   * Stage c scores of the heads the agent receives (stages-b-c.md §17.10: after `limit`, redactions and the delivery
   * cut, in every order); null where a head was not sent (a proposal).
   */
  scores: readonly (number | null)[];
  /** Stage c ran for the search, so a score can vouch for relevance at all. */
  reranked: boolean;
  proactive: boolean;
  /** The JEV verdict: how likely the heads answer the query; null when none was given. */
  verdict: number | null;
  /** The verdict judged heads the agent does not receive (stages-b-c.md §17.10): it caps at `partial`. */
  verdictVoided?: boolean;
}

const ORDER: readonly Coverage[] = ["none", "partial", "covered"];

function lower(a: Coverage, b: Coverage): Coverage {
  return ORDER[Math.min(ORDER.indexOf(a), ORDER.indexOf(b))] ?? "none";
}

/**
 * What the verdict allows at most. It only lowers: a JEV verdict never vouches (docs/memory.md, "Rule for every use of JEV").
 * `voided`: it judged heads the agent does not receive (§17.10). Fewer heads never answer more, so a low verdict still
 * holds for the delivered part; a high one cannot vouch for it, so it allows `partial` at most (S4).
 */
export function verdictCeiling(verdict: number | null, voided = false): Coverage {
  if (verdict === null) return "covered";
  const ceiling: Coverage = verdict < COVERAGE_NONE_BELOW ? "none" : verdict < COVERAGE_PARTIAL_BELOW ? "partial" : "covered";
  return voided ? lower(ceiling, "partial") : ceiling;
}

/** The higher of two claims, for the best verdict over several scopes. */
export function coverageRank(coverage: Coverage): number {
  return ORDER.indexOf(coverage);
}

/**
 * `coverage` from the stages and the relevance threshold: `none` without a head, `covered` only when
 * stage c scored a head at the threshold of the use, otherwise `partial`, because terms that match
 * prove no relevance. The heads stay in the answer whatever this says; only the claim changes.
 */
export function coverageOf(facts: CoverageFacts, thresholds: RelevanceThresholds): Coverage {
  if (facts.scores.length === 0) return "none";
  const threshold = facts.proactive ? thresholds.relevance_proactive : thresholds.relevance_conversation;
  const reached = facts.reranked && facts.scores.some((score) => score !== null && score >= threshold);
  return lower(reached ? "covered" : "partial", verdictCeiling(facts.verdict, facts.verdictVoided));
}

/** `coverage` of an answer that lists what is stored about something, without a query to judge. */
export function listCoverage(lines: number, truncated: boolean): Coverage {
  if (lines === 0) return "none";
  return truncated ? "partial" : "covered";
}
