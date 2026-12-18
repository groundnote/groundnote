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
   * Stage c scores of the heads of the answer, or for a scope with `search_order: "pool"` of the heads c's order would
   * show there (stages-b-c.md §17.3); null where a head was not sent (a proposal). Empty when the answer is.
   */
  scores: readonly (number | null)[];
  /** Stage c ran for the search, so a score can vouch for relevance at all. */
  reranked: boolean;
  proactive: boolean;
  /** The JEV verdict: how likely the heads answer the query; null when none was given. */
  verdict: number | null;
}

const ORDER: readonly Coverage[] = ["none", "partial", "covered"];

function lower(a: Coverage, b: Coverage): Coverage {
  return ORDER[Math.min(ORDER.indexOf(a), ORDER.indexOf(b))] ?? "none";
}

/** What the verdict allows at most. It only lowers: a JEV verdict never vouches (docs/memory.md, "Rule for every use of JEV"). */
function verdictCeiling(verdict: number | null): Coverage {
  if (verdict === null) return "covered";
  if (verdict < COVERAGE_NONE_BELOW) return "none";
  return verdict < COVERAGE_PARTIAL_BELOW ? "partial" : "covered";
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
  return lower(reached ? "covered" : "partial", verdictCeiling(facts.verdict));
}

/** `coverage` of an answer that lists what is stored about something, without a query to judge. */
export function listCoverage(lines: number, truncated: boolean): Coverage {
  if (lines === 0) return "none";
  return truncated ? "partial" : "covered";
}
