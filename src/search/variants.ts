import type { Language } from "./stopwords.js";
import { charCount, phrase } from "./terms.js";

export const MAX_VARIANTS = 6;
const MIN_STEM = 3;

const SPELLING: readonly (readonly [string, string])[] = [
  ["ä", "ae"],
  ["ö", "oe"],
  ["ü", "ue"],
  ["ß", "ss"],
];

const SUFFIXES: Record<Language, readonly string[]> = {
  de: ["ern", "en", "er", "es", "n", "e", "s"],
  en: ["ing", "ed", "es", "s"],
};

function suffixesFor(languages: readonly Language[]): string[] {
  const unique = [...new Set(languages.flatMap((language) => SUFFIXES[language]))];
  return unique.sort((a, b) => b.length - a.length);
}

function spellings(term: string): string[] {
  let forward = term;
  let backward = term;
  for (const [umlaut, ascii] of SPELLING) {
    forward = forward.replaceAll(umlaut, ascii);
    backward = backward.replaceAll(ascii, umlaut);
  }
  return [forward, backward];
}

/** One strip of the longest matching suffix of the last word, if the stem keeps ≥ 3 characters. */
function stem(term: string, suffixes: readonly string[]): string | null {
  const lastWord = term.slice(term.lastIndexOf(" ") + 1);
  for (const suffix of suffixes) {
    if (lastWord.endsWith(suffix) && charCount(lastWord) - suffix.length >= MIN_STEM) {
      return term.slice(0, term.length - suffix.length);
    }
  }
  return null;
}

/**
 * Section 7.2: the term, synonyms of every configured group containing it, ä/ae ö/oe ü/ue ß/ss in
 * both directions, one inflection strip — at most 6, in that priority order.
 */
export function variantsFor(
  term: string,
  synonyms: readonly (readonly string[])[],
  languages: readonly Language[],
): string[] {
  const candidates: string[] = [term];
  for (const group of synonyms) {
    const members = group.map(phrase);
    if (members.includes(term)) candidates.push(...members);
  }
  candidates.push(...spellings(term));
  const stripped = stem(term, suffixesFor(languages));
  if (stripped !== null) candidates.push(stripped);
  return [...new Set(candidates.filter((c) => c.length > 0))].slice(0, MAX_VARIANTS);
}
