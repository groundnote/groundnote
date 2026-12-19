import type { PseudonymTable } from "./pseudonyms.js";

/**
 * The stage c probe of the measurement (docs/search/stages-b-c.md §18, eval/nutzen/SCHNITT.md §7.12): what stage c may
 * see and ask beyond rule 12, for `eval:nutzen run --variant` only. No configuration key, no request field and no tool
 * reaches it, and `src/main.ts` never passes it (test/search/rerank/probe-boundary.test.ts). Without it stage c runs
 * byte for byte as without this file.
 */

/**
 * The parts of a candidate text, in the order they are sent; `statement` is today's text and always first. Structured
 * fields only: the free text features (quote, details, context, subject and title) were locked by variant A and taken
 * out by the lead's decision R5 (V-29, 19.12.2026); bringing them back needs new code, names from the person register
 * instead of a heuristic (eval/nutzen/SCHNITT.md, open point „Freitextmerkmale“).
 */
export const CANDIDATE_FEATURES = ["statement", "source_type", "date_validity", "speaker_sender", "status", "superseded"] as const;
export type CandidateFeature = (typeof CANDIDATE_FEATURES)[number];

/** Which heads stage c is given: `decided` is rule 12 (proposals never leave), `visible` every head the pool holds. */
export type StageCAdmission = "decided" | "visible";

/** What a search serves, as the request of stage c reads it. */
export type RequestPurpose = "lookup" | "message";

export interface StageCProbe {
  /** "decided": rule 12. "visible": every head the pool holds, proposals too, the first RERANK_CANDIDATES. */
  admit: StageCAdmission;
  /** In this order, "statement" first and required; ["statement"] is today's text. */
  features: readonly CandidateFeature[];
  /** Stage c's request (score and cover) from the search text and purpose: no Db, no candidate. Absent: today's. */
  request?: (text: string, purpose: RequestPurpose) => string;
  /**
   * The pseudonym table of the measured case now running (variant D, §18.5): one per case, so a person is named alike in
   * every search, text and call of it. Set, stage c replaces every person and masks personal data in all it sends.
   */
  pseudonyms?: () => PseudonymTable;
}

/** A feature list that does not start with `statement` or names a feature twice would measure another text. */
export function checkedFeatures(features: readonly CandidateFeature[]): readonly CandidateFeature[] {
  if (features[0] !== "statement") throw new Error("a stage c probe sends the statement first");
  if (new Set(features).size !== features.length) throw new Error("a stage c probe names each feature once");
  return features;
}

/**
 * A probe whose feature list does not start with `statement` or names a feature twice would measure another text; one
 * with a feature beyond the statement and no pseudonym table would send names in clear (variant D, review of #594, S3).
 */
export function checkedProbe(probe: StageCProbe): StageCProbe {
  checkedFeatures(probe.features);
  if (probe.features.length > 1 && probe.pseudonyms === undefined) throw new Error("a stage c probe sends a feature beyond the statement only with a pseudonym table");
  return probe;
}
