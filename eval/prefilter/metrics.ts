/**
 * Measure of a pre-filter in front of the extraction: a mail is skipped when its score P(useful)
 * is below `t`. Labels come from extraction jobs (`done` = useful 1, `empty` = 0).
 */
export interface Scored {
  label: 0 | 1;
  score: number;
}

export interface Cut {
  threshold: number;
  /** share of useful mails still extracted */
  usefulKept: number;
  usefulLost: number;
  emptyCaught: number;
  /** share of all mails whose extraction is saved */
  saved: number;
}

export function cutAt(items: readonly Scored[], threshold: number): Cut {
  const useful = items.filter((i) => i.label === 1);
  const empty = items.filter((i) => i.label === 0);
  const usefulLost = useful.filter((i) => i.score < threshold).length;
  const skipped = items.filter((i) => i.score < threshold).length;
  return {
    threshold,
    usefulKept: useful.length === 0 ? NaN : (useful.length - usefulLost) / useful.length,
    usefulLost,
    emptyCaught: empty.filter((i) => i.score < threshold).length,
    saved: items.length === 0 ? NaN : skipped / items.length,
  };
}

/**
 * The largest threshold (among the observed scores and 0) that keeps at least `keep` of the useful
 * mails. Chosen on the measured scores themselves, so the saving it reports is an upper bound.
 */
export function bestCut(items: readonly Scored[], keep = 0.98): Cut {
  const candidates = [0, ...new Set(items.map((i) => i.score))].sort((a, b) => a - b);
  let best = cutAt(items, 0);
  for (const t of candidates) {
    const cut = cutAt(items, t);
    if (cut.usefulKept >= keep) best = cut;
  }
  return best;
}

/** Probability that a random useful mail scores above a random empty one (ties count half). */
export function auc(items: readonly Scored[]): number {
  const useful = items.filter((i) => i.label === 1);
  const empty = items.filter((i) => i.label === 0);
  if (useful.length === 0 || empty.length === 0) return NaN;
  let sum = 0;
  for (const u of useful) for (const e of empty) sum += u.score > e.score ? 1 : u.score === e.score ? 0.5 : 0;
  return sum / (useful.length * empty.length);
}
