import { nameSkeleton } from "../text/skeleton.js";

/** Name normalization and string similarity for entity_resolve (docs/graph.md §5). */

const LEGAL_FORMS: ReadonlySet<string> = new Set([
  "gmbh", "mbh", "ag", "kg", "ohg", "ug", "gbr", "ev", "se", "co", "inc", "ltd", "llc", "plc",
]);

export function normalize(text: string): string {
  return split(text).name;
}

/** The trailing legal forms `normalize` drops, in order (`acme gmbh co kg` → `gmbh co kg`); empty when none. */
export function legalFormOf(text: string): string {
  return split(text).legalForm;
}

function split(text: string): { name: string; legalForm: string } {
  const folded = nameSkeleton(text)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  const tokens = folded === "" ? [] : folded.split(" ");
  const dropped: string[] = [];
  while (tokens.length > 1 && LEGAL_FORMS.has(tokens[tokens.length - 1] ?? "")) dropped.unshift(tokens.pop() ?? "");
  return { name: tokens.join(" "), legalForm: dropped.join(" ") };
}

/**
 * The name two siblings may not share: what the eye cannot tell apart counts as equal (`Асmе`/`Acme`,
 * `Müller`/`Mueller`, `Acme  GmbH`/`Acme GmbH`). Punctuation and legal forms stay, so this is narrower than `normalize`.
 */
export function uniqueKey(name: string): string {
  return nameSkeleton(name).replace(/\s+/gu, " ").trim();
}

export function tokensOf(normalized: string): string[] {
  return normalized === "" ? [] : normalized.split(" ");
}

export function initialsOf(normalized: string): string {
  return tokensOf(normalized)
    .map((token) => Array.from(token)[0] ?? "")
    .join("");
}

/**
 * Optimal string alignment distance (Levenshtein plus adjacent transposition), exact up to `max`;
 * any larger distance is returned as `max + 1`. Only the diagonal band |i − j| ≤ max is computed
 * (a cell outside it is at least |i − j|), and the row minimum never decreases, so the walk stops
 * once it exceeds `max`: cost O(max · length) instead of O(length²) (§5.3).
 */
export function osaDistance(a: string, b: string, max: number): number {
  const s = Array.from(a);
  const t = Array.from(b);
  const over = max + 1;
  if (Math.abs(s.length - t.length) > max) return over;
  // Row i holds band[d] = D(i, i − max + d) for d in 0 … 2·max; the same d is the same diagonal.
  const width = 2 * max + 1;
  const band = (i: number): number[] =>
    Array.from({ length: width }, (_, d) => {
      const j = i - max + d;
      return j === 0 || (i === 0 && j > 0) ? Math.min(i + j, over) : over;
    });
  let before = band(0);
  let previous = band(0);
  for (let i = 1; i <= s.length; i++) {
    const row = band(i);
    let rowMin = over;
    for (let d = 0; d < width; d++) {
      const j = i - max + d;
      if (j < 1 || j > t.length) {
        rowMin = Math.min(rowMin, row[d] ?? over);
        continue;
      }
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      let best = Math.min((previous[d + 1] ?? over) + 1, (row[d - 1] ?? over) + 1, (previous[d] ?? over) + cost);
      if (i > 1 && j > 1 && s[i - 1] === t[j - 2] && s[i - 2] === t[j - 1]) best = Math.min(best, (before[d] ?? over) + 1);
      const value = Math.min(best, over);
      row[d] = value;
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > max) return over;
    before = previous;
    previous = row;
  }
  return previous[t.length - s.length + max] ?? over;
}

/** Trigrams of `s` padded with two spaces in front and one behind. */
export function paddedTrigrams(s: string): Set<string> {
  const chars = Array.from(`  ${s} `);
  const grams = new Set<string>();
  for (let i = 0; i + 3 <= chars.length; i++) grams.add(chars.slice(i, i + 3).join(""));
  return grams;
}

export function dice(a: Set<string>, b: Set<string>): number {
  if (a.size + b.size === 0) return 0;
  let common = 0;
  for (const gram of a) if (b.has(gram)) common++;
  return (2 * common) / (a.size + b.size);
}

/** Unpadded trigrams, the units of the FTS5 trigram tokenizer. */
export function rawTrigrams(s: string): string[] {
  const chars = Array.from(s);
  const grams = new Set<string>();
  for (let i = 0; i + 3 <= chars.length; i++) grams.add(chars.slice(i, i + 3).join(""));
  return [...grams];
}
