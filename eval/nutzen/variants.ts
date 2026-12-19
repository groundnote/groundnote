import type { SearchOrder } from "../../src/config/file.js";
import { CANDIDATE_FEATURES, checkedProbe, type CandidateFeature, type StageCProbe } from "../../src/search/rerank/probe.js";
import type { PseudonymTable } from "../../src/search/rerank/pseudonyms.js";
import { UseRunError } from "./instance.js";
import { REQUESTS } from "./requests.js";

/**
 * The variants of F1 (eval/nutzen/SCHNITT.md §7.12): production as the server runs, pool (order rule without the
 * model, #592) and jev-only (every visible head, the model's order). Ruben 18.12.2026: „Ja, für die kontrollierte
 * Messung mit echten Vorschlagssätzen aus privat und sylvester-ug … Noch keine produktive Erweiterung“.
 */
export const VARIANTS = ["production", "pool", "jev-only"] as const;
export type Variant = (typeof VARIANTS)[number];

/**
 * Free text the lead locked (variant A, 19.12.2026, after the second failed attempt at the name heuristic): quote,
 * details, context, subject and title may name anyone in any form, and three review rounds still found names passing.
 * Asking for one is a usage error before any copy or call, the dry run too. Open until a robust way, for example names
 * from the person register instead of a heuristic (stages-b-c.md §18.5).
 */
export const LOCKED_FEATURES: readonly CandidateFeature[] = ["subject_title", "quote", "details", "context"];

/**
 * Released for a real run. Variant D, Ruben 18.12.2026, about 20:45 (hq
 * docs/konzepte/2026-12-17-jev-schattenbetrieb/entscheidungen/2026-12-18-2045-messung-zusatzfelder-und-abdeckung.md),
 * cut to its structured features by variant A: source type, date and validity, status, the superseded mark, speaker and
 * sender only as consistent pseudonyms from the structured fields; only for privat and sylvester-ug. „Rollen und
 * Zuständigkeiten“ has no column to read and no feature (stages-b-c.md §18.5). A request waits for a release of its
 * own: a PR changing these constants.
 */
export const RELEASED_FEATURES: readonly CandidateFeature[] = CANDIDATE_FEATURES.filter((feature) => !LOCKED_FEATURES.includes(feature));
export const RELEASED_REQUESTS: readonly string[] = [];
/** The scopes of F1: only there may a probe admit proposals (`visible`). */
export const VISIBLE_SCOPES: readonly string[] = ["privat", "sylvester-ug"];

export function parseVariants(value: string): Variant[] {
  const names = value.split(",").map((v) => v.trim());
  const out: Variant[] = [];
  for (const name of names) {
    const variant = VARIANTS.find((v) => v === name);
    if (variant === undefined) throw new UseRunError("usage", `unknown variant ${name}; known: ${VARIANTS.join(", ")}`);
    if (out.includes(variant)) throw new UseRunError("usage", `variant ${name} named twice`);
    out.push(variant);
  }
  return out;
}

export function parseFeatures(value: string | undefined): CandidateFeature[] {
  if (value === undefined) return ["statement"];
  const out: CandidateFeature[] = [];
  for (const name of value.split(",").map((v) => v.trim())) {
    const feature = CANDIDATE_FEATURES.find((f) => f === name);
    if (feature === undefined) throw new UseRunError("usage", `unknown feature ${name}; known: ${CANDIDATE_FEATURES.join(", ")}`);
    out.push(feature);
  }
  try {
    checkedProbe({ admit: "visible", features: out });
  } catch {
    throw new UseRunError("usage", "--features names statement first and each feature once");
  }
  return out;
}

/** `--features`: one set, or sets apart by `;` for the ablation, each a jev-only run of its own (SCHNITT §7.12). */
export function parseFeatureSets(value: string | undefined): CandidateFeature[][] {
  if (value === undefined) return [["statement"]];
  const sets = value.split(";").map((set) => parseFeatures(set));
  const keys = sets.map((set) => set.join(","));
  if (new Set(keys).size !== keys.length) throw new UseRunError("usage", "--features names a set twice");
  return sets;
}

/** One measured run of a scope: production and pool once, jev-only once per feature set. */
export interface VariantRun {
  variant: Variant;
  features: readonly CandidateFeature[];
  request: string | undefined;
}

/**
 * The runs of one call. S4 (seam review): a run with features beyond the statement sends every text of a case through
 * the case's pseudonym table; a variant in clear text beside it (production, pool, jev-only with the statement alone)
 * would send the same cases' names in clear, so such a mix is refused before any copy or call.
 */
export function variantRuns(variants: readonly Variant[], sets: readonly (readonly CandidateFeature[])[], request: string | undefined): VariantRun[] {
  const runs = variants.flatMap((variant): VariantRun[] =>
    variant === "jev-only" ? sets.map((features) => ({ variant, features, request })) : [{ variant, features: ["statement"], request: undefined }],
  );
  const shielded = runs.filter((run) => run.features.some((feature) => feature !== "statement"));
  if (shielded.length > 0 && shielded.length < runs.length) throw new UseRunError("usage", "features beyond the statement run alone: no variant in clear text (production, pool, the statement alone) in the same run");
  return runs;
}

export interface VariantPlan {
  variants: readonly Variant[];
  features: readonly CandidateFeature[];
  request: string | undefined;
  scopes: readonly string[];
  dryRun: boolean;
}

/** Before the first copy: anything not released ends `release-missing`; the dry run sends nothing and is excepted. */
export function releaseCheck(plan: VariantPlan): void {
  if (plan.request !== undefined && !(plan.request in REQUESTS)) throw new UseRunError("usage", `unknown request ${plan.request}`);
  const locked = plan.features.filter((f) => LOCKED_FEATURES.includes(f));
  if (locked.length > 0) throw new UseRunError("usage", `features ${locked.join(", ")} are locked: free text stays out (variant A)`);
  if (plan.dryRun) return;
  const unreleased = plan.features.filter((f) => !RELEASED_FEATURES.includes(f));
  if (unreleased.length > 0) throw new UseRunError("release-missing", `features ${unreleased.join(", ")} are not released for a real run`);
  if (plan.request !== undefined && !RELEASED_REQUESTS.includes(plan.request)) throw new UseRunError("release-missing", `request ${plan.request} is not released for a real run`);
  if (!plan.variants.includes("jev-only")) return;
  const outside = plan.scopes.filter((s) => !VISIBLE_SCOPES.includes(s));
  if (outside.length > 0) throw new UseRunError("release-missing", `jev-only sends proposals, released only for ${VISIBLE_SCOPES.join(" and ")}; not for ${outside.join(", ")}`);
}

export function searchOrderOf(variant: Variant): SearchOrder {
  return variant === "pool" ? "pool" : "reranker";
}

/**
 * Production and pool run today's stage c byte for byte: no probe. jev-only with the statement alone is F1's text;
 * any feature beyond it needs the case's pseudonym table (variant D), and a probe without one is refused.
 */
export function probeOf(variant: Variant, features: readonly CandidateFeature[], request: string | undefined, pseudonyms?: () => PseudonymTable): StageCProbe | undefined {
  if (variant !== "jev-only") return undefined;
  const named = request === undefined ? undefined : REQUESTS[request];
  const extra = features.some((feature) => feature !== "statement");
  if (extra && pseudonyms === undefined) throw new UseRunError("usage", "features beyond the statement are sent only with a pseudonym table per case");
  return checkedProbe({ admit: "visible", features: [...features], ...(named === undefined ? {} : { request: named }), ...(extra && pseudonyms !== undefined ? { pseudonyms } : {}) });
}
