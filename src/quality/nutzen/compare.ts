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
  /**
   * SHA-256 of the ids of the cases the run measured (sorted, one per line): a bestand list (`--stages abc`) leaves cases
   * out, and a baseline over other cases counts those as lost. Null in a baseline set before it was kept: no basis.
   */
  kept_sha256: string | null;
  frozen_sha256: string;
  /**
   * The search stages that ran: `a` (lexical only, as production), `ab` (with an embedding model) or `abc` (with the JEV
   * reranker as well, an explicit comparison of JEV models, V-29).
   */
  stages: "a" | "ab" | "abc";
  /** The embedding model of stage b; null for `a`. */
  model: string | null;
  /** The JEV model of stage c; null for `a` and `ab`. */
  jev_model: string | null;
  /** A baseline set before V5 has no `default_top1`/`default_top5`: those alarm only after a new `baseline set`. */
  metrics: Partial<Record<UseMetric, Fraction>>;
  top5_hits: readonly string[];
  /** Person verdicts on the previous run's unconfirmed heads (§17.8); null where none were read. */
  unconfirmed_wrong: Fraction | null;
  /** The variant of stage c (SCHNITT §7.12); absent: `production`, features `["statement"]`, no request. */
  variant?: string | undefined;
  features?: readonly string[] | undefined;
  request?: string | undefined;
}

/** A baseline holds only for the same variant, features and request; absent is production as the server runs. */
function variantKey(m: Measured): string {
  return JSON.stringify([m.variant ?? "production", m.features ?? ["statement"], m.request ?? null]);
}

export type Verdict = "ok" | "drift" | "loud" | "no-baseline";
/** `none`: below {@link MIN_JUDGED} judged heads in the run or the baseline, or a baseline without verdicts. */
export type WrongVerdict = "ok" | "drift" | "loud" | "none";

export interface Comparison {
  /** Of the case metrics against a valid baseline (SCHNITT §3.2). */
  verdict: Verdict;
  loud: UseMetric[];
  drift: UseMetric[];
  /** Case ids that lost or won a top-5 hit against the baseline. */
  changed: { lost: string[]; won: string[] };
  /**
   * Of `unconfirmed_wrong` (§17.8), apart from `verdict`: its heads are judged in a later copy than the one they were
   * shown in, so it is read when the case metrics have no baseline, and never turns `no-baseline` into another verdict.
   */
  wrong: WrongVerdict;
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
  if (baseline.kept_sha256 === null || baseline.kept_sha256 !== run.kept_sha256) return false;
  if (variantKey(baseline) !== variantKey(run)) return false;
  return baseline.cases_sha256 === run.cases_sha256 && baseline.frozen_sha256 === run.frozen_sha256 && baseline.stages === run.stages && baseline.model === run.model && baseline.jev_model === run.jev_model;
}

/**
 * Wrong heads beyond what the baseline's share predicts for this run's judged heads, in heads. Read across frozen copies:
 * the verdicts come from a later copy than the heads, so the case keys of {@link validFor} cannot hold here.
 */
function wrongVerdict(baseline: Measured | null, run: Measured): WrongVerdict {
  const base = baseline?.unconfirmed_wrong ?? null;
  const now = run.unconfirmed_wrong;
  if (base === null || now === null || base.denominator < MIN_JUDGED || now.denominator < MIN_JUDGED) return "none";
  const excess = now.numerator - (base.numerator / base.denominator) * now.denominator;
  return excess >= 2 ? "loud" : excess >= 1 ? "drift" : "ok";
}

export function compareUse(baseline: Measured | null, run: Measured): Comparison {
  const loud: UseMetric[] = [];
  const drift: UseMetric[] = [];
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
  const changed = valid ? changedCases(baseline.top5_hits, run.top5_hits) : { lost: [], won: [] };
  const verdict: Verdict = !valid ? "no-baseline" : loud.length > 0 ? "loud" : drift.length > 0 ? "drift" : "ok";
  return { verdict, loud, drift, changed, wrong: wrongVerdict(baseline, run) };
}

function changedCases(baseline: readonly string[], run: readonly string[]): Comparison["changed"] {
  const before = new Set(baseline);
  const after = new Set(run);
  return { lost: [...before].filter((id) => !after.has(id)).sort(), won: [...after].filter((id) => !before.has(id)).sort() };
}
