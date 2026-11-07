/**
 * Restricted Damerau-Levenshtein distance (insert, delete, substitute, swap of neighbours) with an
 * upper bound: returns `max + 1` as soon as the distance must exceed `max`.
 */
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const n = b.length;
  let prev2 = new Array<number>(n + 1).fill(0);
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let cur = new Array<number>(n + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    let rowMin = i;
    for (let j = 1; j <= n; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      let v = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
      if (i > 1 && j > 1 && a.charCodeAt(i - 1) === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === b.charCodeAt(j - 1)) {
        v = Math.min(v, (prev2[j - 2] ?? 0) + 1);
      }
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    [prev2, prev, cur] = [prev, cur, prev2];
  }
  return prev[n] ?? max + 1;
}

/** Allowed edits for a word of this length: none under 5 chars, 1 up to 7, 2 from 8. */
export function allowedEdits(length: number): number {
  if (length < 5) return 0;
  return length < 8 ? 1 : 2;
}

export interface Correction {
  term: string;
  distance: number;
  df: number;
}

/** Padded bigrams of a word ("^w", …, "d$"): an edit changes at most two of them. */
export function bigrams(word: string): string[] {
  const p = `^${word}$`;
  const out: string[] = [];
  for (let i = 0; i + 2 <= p.length; i++) out.push(p.slice(i, i + 2));
  return out;
}

/**
 * Candidate terms within the allowed edit distance of `word`, best first (distance, then more
 * documents, then alphabetical), at most `limit`. `candidates` may contain more terms; they are
 * filtered here.
 */
export function corrections(
  word: string,
  candidates: Iterable<string>,
  df: (term: string) => number,
  limit = 3,
): Correction[] {
  const max = allowedEdits(word.length);
  if (max === 0) return [];
  const found: Correction[] = [];
  for (const term of candidates) {
    if (term === word || Math.abs(term.length - word.length) > max) continue;
    const d = editDistance(word, term, max);
    if (d <= max) found.push({ term, distance: d, df: df(term) });
  }
  found.sort((x, y) => x.distance - y.distance || y.df - x.df || (x.term < y.term ? -1 : x.term > y.term ? 1 : 0));
  return found.slice(0, limit);
}
