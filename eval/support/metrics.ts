import { verdictOf } from "../../src/extraction/support.js";
import { auc } from "../prefilter/metrics.js";
import { KINDS, type SupportReference } from "./cases.js";

export interface ScoredCase {
  support: SupportReference["support"];
  kind: SupportReference["kind"];
  score: number;
}

export interface Verdicts {
  n: number;
  supported: number;
  partial: number;
  unsupported: number;
}

export interface SupportMetrics {
  /** Cases with a clear reference; the ambiguous ones count in `byKind` only. */
  clear: number;
  /** Clear cases the server would treat as the reference says; `partial` holds a proposal like `unsupported`. */
  right: number;
  /** Reference unsupported, verdict `supported`: the dangerous error, since the proposal is not held back. */
  wrongSupported: number;
  /** Reference supported, verdict `partial` or `unsupported`: a person has to look without need. */
  wrongHeld: number;
  /** Probability that a supported case scores above an unsupported one; NaN (null in the file) without both. */
  auc: number;
  byKind: Partial<Record<SupportReference["kind"], Verdicts>>;
}

function tally(cases: readonly ScoredCase[]): Verdicts {
  const count = (support: string): number => cases.filter((c) => verdictOf(c.score).support === support).length;
  return { n: cases.length, supported: count("supported"), partial: count("partial"), unsupported: count("unsupported") };
}

/** Verdicts at the server's own boundaries (`verdictOf`) against the reference. */
export function supportMetrics(cases: readonly ScoredCase[]): SupportMetrics {
  const clear = cases.filter((c) => c.support !== "ambiguous");
  const passes = (c: ScoredCase): boolean => verdictOf(c.score).support === "supported";
  const wrongSupported = clear.filter((c) => c.support === "unsupported" && passes(c)).length;
  const wrongHeld = clear.filter((c) => c.support === "supported" && !passes(c)).length;
  const byKind = Object.fromEntries(KINDS.flatMap((kind) => {
    const of = cases.filter((c) => c.kind === kind);
    return of.length === 0 ? [] : [[kind, tally(of)]];
  }));
  return {
    clear: clear.length,
    right: clear.length - wrongSupported - wrongHeld,
    wrongSupported,
    wrongHeld,
    auc: Number(auc(clear.map((c) => ({ label: c.support === "supported" ? 1 : 0, score: c.score }))).toFixed(3)),
    byKind,
  };
}
