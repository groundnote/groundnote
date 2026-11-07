import { GERMAN_LEXICON } from "./lexicon-de.js";
import { STOPWORDS } from "./stopwords.js";

/** Linking elements (Fugenelemente) between two parts, longest first. "" = no linking element. */
const LINKS = ["ens", "es", "en", "er", "s", "n", "e", ""] as const;
/** Inflection endings allowed after the last part. */
const ENDINGS = ["", "e", "n", "en", "er", "ern", "es", "s", "ten", "ung", "ungen"] as const;

const MIN_WORD = 7;
const MIN_PART = 3;
/** Longer "words" are not language (URLs, hashes, pasted junk); the split would cost O(n³). */
export const MAX_WORD = 40;
const MAX_PART = Math.max(...[...GERMAN_LEXICON].map((w) => w.length), 24);

/**
 * Words that are never a part of their own. They mostly act as prefixes: their compounds mean
 * something else than the sum of the parts ("Vollmacht" is not "voll" + "macht", "Vollzug" not
 * "voll" + "Zug", "Halbleiter" not "halb" + "Leiter"), and as a part they would match every rule
 * that merely uses the word. Kept small on purpose; the German stop words (nach, vor, unter,
 * über, mehr, ganz, macht, gibt …) are excluded as well, see `isPrefixOnly`.
 */
const PREFIX_PARTS: ReadonlySet<string> = new Set([
  "ab", // Abnahme, Abzug
  "los", // Losbrechmoment, Loslager
  "voll", // Vollmacht, Vollzug, Volleinspeisung
  "frei", // Freigabe, Freilauf, Freistellung
  "halb", // Halbleiter, Halbzeug
]);

const MAX_PREFIX = Math.max(...[...PREFIX_PARTS, ...STOPWORDS.de].map((w) => w.length));

/** True for a function word or prefix that may only start a part, never be one. */
function isPrefixOnly(word: string): boolean {
  return PREFIX_PARTS.has(word) || STOPWORDS.de.has(word);
}

interface Split {
  parts: string[];
  /** Characters covered by lexicon words (more is better at equal part count). */
  covered: number;
}

/**
 * Splits a folded German compound into its parts ("warmepumpenforderantrag" → warme, pumpe,
 * forder, antrag). Returns [] for words that are not compounds, are in the lexicon themselves,
 * or cannot be covered completely. A prefix-only word (`isPrefixOnly`) is never a part; it stays
 * glued to the word after it, so "uberspannungsschutz" → uberspannung, schutz and "vollmacht"
 * is not split at all. Deterministic: fewest parts, then most lexicon coverage, then
 * leftmost-longest first part.
 */
export function decompound(word: string, extra?: { has(word: string): boolean }): string[] {
  if (word.length < MIN_WORD || word.length > MAX_WORD || !/^\p{L}+$/u.test(word)) return [];
  const listed = (w: string): boolean => GERMAN_LEXICON.has(w) || (w.length >= 4 && (extra?.has(w) ?? false));
  if (listed(word)) return [];
  const known = (w: string): boolean => !isPrefixOnly(w) && listed(w);
  // a part is a known word, or one prefix-only word glued to a known word ("uber" + "spannung")
  const part = (w: string): boolean => {
    if (known(w)) return true;
    for (let k = 2; k <= Math.min(MAX_PREFIX, w.length - MIN_PART); k++) {
      if (isPrefixOnly(w.slice(0, k)) && known(w.slice(k))) return true;
    }
    return false;
  };
  const memo = new Map<number, Split | null>();

  // best split of word[from..] into ≥ 1 parts
  const solve = (from: number): Split | null => {
    const cached = memo.get(from);
    if (cached !== undefined) return cached;
    let best: Split | null = null;
    const consider = (candidate: Split): void => {
      if (
        best === null ||
        candidate.parts.length < best.parts.length ||
        (candidate.parts.length === best.parts.length && candidate.covered > best.covered)
      ) {
        best = candidate;
      }
    };
    for (let end = Math.min(word.length, from + MAX_PART); end - from >= MIN_PART; end--) {
      const piece = word.slice(from, end);
      if (!part(piece)) continue;
      const restStart = end;
      // last part, with an inflection ending
      const tail = word.slice(restStart);
      if ((ENDINGS as readonly string[]).includes(tail)) {
        consider({ parts: [piece], covered: piece.length });
      }
      for (const link of LINKS) {
        if (!word.startsWith(link, restStart)) continue;
        const next = restStart + link.length;
        if (word.length - next < MIN_PART) continue;
        const rest = solve(next);
        if (rest !== null) consider({ parts: [piece, ...rest.parts], covered: piece.length + rest.covered });
      }
    }
    memo.set(from, best);
    return best;
  };

  const result = solve(0);
  return result !== null && result.parts.length >= 2 ? result.parts : [];
}
