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
  /** A baseline set before V5 has no `default_top1`/`default_top5`: those alarm only after a new `baseline set`. */
  metrics: Partial<Record<UseMetric, Fraction>>;
  top5_hits: readonly string[];
  /** Person verdicts on the previous run's unconfirmed heads (§17.8); null where none were read. */
  unconfirmed_wrong: Fraction | null;
}

export type Verdict = "ok" | "drift" | "loud" | "no-baseline";
export type AlarmKey = UseMetric | "unconfirmed_wrong";

export interface Comparison {
  verdict: Verdict;
  loud: AlarmKey[];
  drift: AlarmKey[];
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
const LOUD_AT: Record<UseMetric, number> = { top1: 2, top5: 2, false_hits: 2, quote_fidelity: 1, default_top1: 2, default_top5: 2 };

/** Below this many judged heads `unconfirmed_wrong` says nothing, in the run and in the baseline (§17.8). */
export const MIN_JUDGED = 20;

export function validFor(baseline: Measured, run: Measured): boolean {
  return baseline.cases_sha256 === run.cases_sha256 && baseline.frozen_sha256 === run.frozen_sha256 && baseline.stages === run.stages && baseline.model === run.model;
}

/**
 * Wrong heads beyond what the baseline's share predicts for this run's judged heads, in heads. Read across frozen copies:
 * the verdicts come from a later copy than the heads, so the case keys of {@link validFor} cannot hold here.
 */
function wrongExcess(baseline: Measured, run: Measured): number {
  const base = baseline.unconfirmed_wrong;
  const now = run.unconfirmed_wrong;
  if (base === null || now === null || base.denominator < MIN_JUDGED || now.denominator < MIN_JUDGED) return 0;
  return now.numerator - (base.numerator / base.denominator) * now.denominator;
}

export function compareUse(baseline: Measured | null, run: Measured): Comparison {
  const loud: AlarmKey[] = [];
  const drift: AlarmKey[] = [];
  const valid = baseline !== null && validFor(baseline, run);
  if (valid) {
    for (const metric of Object.keys(LOUD_AT) as UseMetric[]) {
      const base = baseline.metrics[metric];
      const now = run.metrics[metric];
      if (base === undefined || now === undefined) continue;
      const by = worse(metric, base, now);
      if (by >= LOUD_AT[metric]) loud.push(metric);
      else if (by >= 1) drift.push(metric);
    }
  }
  const excess = baseline === null ? 0 : wrongExcess(baseline, run);
  if (excess >= 2) loud.push("unconfirmed_wrong");
  else if (excess >= 1) drift.push("unconfirmed_wrong");
  const changed = valid ? changedCases(baseline.top5_hits, run.top5_hits) : { lost: [], won: [] };
  const verdict: Verdict = loud.length > 0 ? "loud" : drift.length > 0 ? "drift" : valid ? "ok" : "no-baseline";
  return { verdict, loud, drift, changed };
}

function changedCases(baseline: readonly string[], run: readonly string[]): Comparison["changed"] {
  const before = new Set(baseline);
  const after = new Set(run);
  return { lost: [...before].filter((id) => !after.has(id)).sort(), won: [...after].filter((id) => !before.has(id)).sort() };
}
