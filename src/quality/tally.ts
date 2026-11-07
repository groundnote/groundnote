import { QUALITY_METRICS, type QualityMetric } from "../contracts/ports.js";
import type { EntryKind } from "../contracts/kinds.js";
import { passes, TARGETS } from "./targets.js";

export type MetricStatus = "green" | "red" | "unmeasured";

/** One line of a run: numbers only. `kinds` are the kinds a red metric blocks. */
export interface MetricVerdict {
  metric: QualityMetric;
  status: MetricStatus;
  numerator: number;
  denominator: number;
  kinds: readonly EntryKind[];
  /** Cases of the set were not measured, so a pass proves nothing and the run is not green. */
  partial: boolean;
  /** Per kind, for the kinds with cases; stored beside the total. */
  byKind: readonly { kind: EntryKind; numerator: number; denominator: number }[];
}

interface Count {
  numerator: number;
  denominator: number;
}

/** Counts per metric and kind while the suites run. */
export class Tally {
  private readonly totals = new Map<QualityMetric, Count>();
  private readonly perKind = new Map<QualityMetric, Map<EntryKind, Count>>();
  private readonly partial = new Set<QualityMetric>();

  add(metric: QualityMetric, counted: boolean, kind: EntryKind | null = null): void {
    bump(this.totals, metric, counted);
    if (kind === null) return;
    const kinds = this.perKind.get(metric) ?? new Map<EntryKind, Count>();
    bump(kinds, kind, counted);
    this.perKind.set(metric, kinds);
  }

  /** The numbers rest on fewer cases than the set holds: a miss is real, a pass proves nothing. */
  incomplete(...metrics: readonly QualityMetric[]): void {
    for (const metric of metrics) this.partial.add(metric);
  }

  verdicts(): MetricVerdict[] {
    return QUALITY_METRICS.map((metric) => this.verdict(metric));
  }

  private verdict(metric: QualityMetric): MetricVerdict {
    const { numerator, denominator } = this.totals.get(metric) ?? { numerator: 0, denominator: 0 };
    const target = TARGETS[metric];
    const byKind = [...(this.perKind.get(metric) ?? [])].map(([kind, count]) => ({ kind, ...count }));
    const partial = this.partial.has(metric);
    const base = { metric, numerator, denominator, byKind, partial };
    if (denominator === 0) return { ...base, status: "unmeasured", kinds: [] };
    // Each kind on its own number: a kind below target is red even when the total passes.
    const missed = target.perKind ? byKind.filter((row) => !passes(target, row.numerator, row.denominator)).map((row) => row.kind) : [];
    if (missed.length === 0 && passes(target, numerator, denominator)) return { ...base, status: partial ? "unmeasured" : "green", kinds: [] };
    return { ...base, status: "red", kinds: missed };
  }
}

function bump<K>(counts: Map<K, Count>, key: K, counted: boolean): void {
  const count = counts.get(key) ?? { numerator: 0, denominator: 0 };
  counts.set(key, { numerator: count.numerator + (counted ? 1 : 0), denominator: count.denominator + 1 });
}
