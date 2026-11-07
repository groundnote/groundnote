/** A word of the input with the facts the later steps need. */
export interface Word {
  /** NFKC, lowercase, not folded. Input for the stemmers. */
  lower: string;
  /** `lower` with diacritics removed and ß → ss: the form stored in the indexes. */
  folded: string;
  /** Capitalized inside a sentence: a German noun or a name. */
  capitalized: boolean;
}

const COMBINING = /\p{M}+/gu;
const SPLIT = /[^\p{L}\p{N}]+/u;

/** Index form of a token: lowercase, without diacritics, ß as ss (unicode61 keeps ß). */
export function fold(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/ß/g, "ss").normalize("NFD").replace(COMBINING, "");
}

/**
 * Splits text into words as the contract does (NFKC, lowercase, split on non letters/digits,
 * drop tokens under 2 chars). Order is kept, duplicates are kept.
 */
export function words(text: string): Word[] {
  const out: Word[] = [];
  let sentenceStart = true;
  for (const piece of text.normalize("NFKC").split(/(\s+)/u)) {
    if (piece.trim() === "") continue;
    for (const raw of piece.split(SPLIT)) {
      if (raw.length < 2) continue;
      const lower = raw.toLowerCase();
      const first = raw.charAt(0);
      out.push({
        lower,
        folded: fold(lower),
        capitalized: !sentenceStart && first !== first.toLowerCase(),
      });
      sentenceStart = false;
    }
    if (/[.!?:]["»«“”)]*$/u.test(piece)) sentenceStart = true;
  }
  return out;
}

/** Joined forms of hyphenated words: "Wärmepumpen-Angebot" → "warmepumpenangebot". */
export function hyphenJoins(text: string): string[] {
  const out: string[] = [];
  for (const m of text.normalize("NFKC").matchAll(/\p{L}{2,}(?:[-‐‑/]\p{L}{2,})+/gu)) {
    out.push(fold(m[0].replace(/[-‐‑/]/gu, "")));
  }
  return out;
}

/**
 * Spelling variants of a folded or lower-case token: ae/oe/ue written for ä/ö/ü (the index stores
 * ä as a), and ss for ß is already folded. Returns the variant or null when nothing changes.
 */
export function umlautTranscriptionVariant(token: string): string | null {
  if (token.length < 5) return null;
  // Only after a consonant other than q: keeps "neue", "Feuer", "Bauer", "queue" intact.
  const v = token.replace(/(?<=[bcdfghjklmnprstvwxz])(ae|oe|ue)/g, (m) => m.charAt(0));
  return v === token ? null : v;
}
