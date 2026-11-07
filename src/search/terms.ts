import { isStopword, type Language } from "./stopwords.js";

export const MAX_TEXT_TERMS = 12;
export const MAX_TERMS = 20;

const SEPARATOR = /[^\p{L}\p{N}]+/u;
const MARKS = /\p{M}+/gu;
const GRAPHEMES = new Intl.Segmenter("und", { granularity: "grapheme" });

/** Length in user-perceived characters. */
export function charCount(text: string): number {
  return Array.from(GRAPHEMES.segment(text)).length;
}

/** NFKC + lowercase, then split on everything that is not a letter or digit. */
export function tokenize(text: string): string[] {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .split(SEPARATOR)
    .filter((token) => token.length > 0);
}

/** A text as a phrase of its tokens (single spaces); empty if it has no tokens. */
export function phrase(text: string): string {
  return tokenize(text).join(" ");
}

/** Tokens with diacritics removed, as the FTS tokenizer (`remove_diacritics 2`) indexes them. */
export function indexTokens(text: string): string[] {
  return tokenize(text).map((token) => token.normalize("NFD").replace(MARKS, "").normalize("NFC"));
}

export interface TermInput {
  text?: string | undefined;
  terms?: readonly string[] | undefined;
}

/**
 * Section 7.1: given terms first (as phrases of their tokens), then the first 12 new tokens of the
 * text that have at least 2 characters and are no stopword; at most 20 in total.
 */
export function extractTerms(input: TermInput, languages: readonly Language[]): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();
  const add = (term: string): void => {
    if (term.length === 0 || seen.has(term) || terms.length >= MAX_TERMS) return;
    seen.add(term);
    terms.push(term);
  };
  for (const given of input.terms ?? []) add(phrase(given));
  if (input.text === undefined) return terms;
  let fromText = 0;
  for (const token of tokenize(input.text)) {
    if (fromText >= MAX_TEXT_TERMS) break;
    if (charCount(token) < 2 || isStopword(token, languages) || seen.has(token)) continue;
    add(token);
    fromText += 1;
  }
  return terms;
}
