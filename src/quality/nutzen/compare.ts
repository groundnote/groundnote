import type { Fraction } from "../suites.js";
import type { UseMetric } from "./measure.js";

/**
 * eval/nutzen/SCHNITT.md §3.2: a run against its baseline, counted in cases. The measure is deterministic, so one
 * case may flip on a float tie in the embedder and is history only; two cannot be explained that way and are loud.
 * Pure: a better run never moves the baseline, only `baseline set` does.
 */

/** What a baseline holds and a run brings: the keys it is valid for, the numbers and the cases with a top-5 hit. */
export interface Measured {
  cases_sha256: string;
  frozen_sha256: string;
  /** The search stages that ran: `a` (lexical only, as production) or `ab` (with an embedding model). */
  stages: "a" | "ab";
  /** The embedding model of stage b; null for `a`. */
  model: string | null;
  metrics: Record<UseMetric, Fraction>;
  top5_hits: readonly string[];
}

export type Verdict = "ok" | "drift" | "loud" | "no-baseline";

export interface Comparison {
  verdict: Verdict;
  loud: UseMetric[];
  drift: UseMetric[];
  /** Case ids that lost or won a top-5 hit against the baseline. */
  changed: { lost: string[]; won: string[] };
}

/** How many cases a metric moved the bad way: hits fewer for top1/top5, hits more for false_hits, unfaithful heads more for quote_fidelity. */
function worse(metric: UseMetric, base: Fraction, run: Fraction): number {
  if (metric === "false_hits") return run.numerator - base.numerator;
  if (metric === "quote_fidelity") return run.denominator - run.numerator - (base.denominator - base.numerator);
  return base.numerator - run.numerator;
}

/** A move of this many cases is loud; one fewer is drift. quote_fidelity has no quiet step: its target is 1. */
const LOUD_AT: Record<UseMetric, number> = { top1: 2, top5: 2, false_hits: 2, quote_fidelity: 1 };

export function validFor(baseline: Measured, run: Measured): boolean {
  return baseline.cases_sha256 === run.cases_sha256 && baseline.frozen_sha256 === run.frozen_sha256 && baseline.stages === run.stages && baseline.model === run.model;
}

export function compareUse(baseline: Measured | null, run: Measured): Comparison {
  if (baseline === null || !validFor(baseline, run)) return { verdict: "no-baseline", loud: [], drift: [], changed: { lost: [], won: [] } };
  const loud: UseMetric[] = [];
  const drift: UseMetric[] = [];
  for (const metric of Object.keys(LOUD_AT) as UseMetric[]) {
    const by = worse(metric, baseline.metrics[metric], run.metrics[metric]);
    if (by >= LOUD_AT[metric]) loud.push(metric);
    else if (by >= 1) drift.push(metric);
  }
  const before = new Set(baseline.top5_hits);
  const after = new Set(run.top5_hits);
  const changed = { lost: [...before].filter((id) => !after.has(id)).sort(), won: [...after].filter((id) => !before.has(id)).sort() };
  const verdict: Verdict = loud.length > 0 ? "loud" : drift.length > 0 ? "drift" : "ok";
  return { verdict, loud, drift, changed };
}
