import { HARD_QUALITY_METRICS, type QualityMetric } from "../contracts/ports.js";

/** The targets of docs/memory.md §10, confirmed by the operator on 2026-11-06. No config reaches them. */
export interface Target {
  direction: "min" | "max";
  limit: number;
  /** Below target the kinds that miss it are blocked, each on its own number. */
  perKind: boolean;
  /** Below target the scope's proactive hints pause (§10, step 3). */
  proactive: boolean;
}

const at = (direction: Target["direction"], limit: number, effect: { perKind?: boolean; proactive?: boolean } = {}): Target => ({
  direction,
  limit,
  perKind: effect.perKind ?? false,
  proactive: effect.proactive ?? false,
});

export const TARGETS: Readonly<Record<QualityMetric, Target>> = {
  capture_recall_commitments: at("min", 0.9, { perKind: true }),
  capture_recall_other: at("min", 0.8, { perKind: true }),
  capture_precision: at("min", 0.9, { perKind: true }),
  quote_rejection_rate: at("max", 0.2, { perKind: true }),
  hit_at_5_conversation: at("min", 0.85, { proactive: true }),
  // "at most 3 of 12": a rate, so the limit holds when the negative cases grow.
  false_alarms_proactive: at("max", 0.25, { proactive: true }),
  superseded_in_top_5: at("max", 0),
  resolution_deterministic: at("min", 1),
  resolution_proposed_precision: at("min", 0.9),
  person_duplicates: at("max", 0.02),
  statements_with_ref: at("min", 1),
  summary_sentences_with_ref: at("min", 1),
  auto_adoption_retract_rate: at("max", 0.05, { perKind: true }),
};

export function isHard(metric: QualityMetric): boolean {
  return (HARD_QUALITY_METRICS as readonly QualityMetric[]).includes(metric);
}

export function passes(target: Target, numerator: number, denominator: number): boolean {
  const value = numerator / denominator;
  return target.direction === "min" ? value >= target.limit : value <= target.limit;
}
