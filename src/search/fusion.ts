/** Reciprocal rank fusion constant of the measurement (docs/search/stages-b-c.md §1). */
export const RRF_K = 60;

/** Σ 1 / (k + rank) over the lists that contain the key; rank is 1-based, a repeat in one list counts once. */
export function rrf<K>(lists: readonly (readonly K[])[], k = RRF_K): Map<K, number> {
  const scores = new Map<K, number>();
  for (const list of lists) {
    const seen = new Set<K>();
    list.forEach((key, index) => {
      if (seen.has(key)) return;
      seen.add(key);
      scores.set(key, (scores.get(key) ?? 0) + 1 / (k + index + 1));
    });
  }
  return scores;
}
