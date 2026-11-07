import { specialTokens } from "./codes.js";
import { decompound } from "./decompound.js";
import type { LexicalFeatures } from "./options.js";
import { stems } from "./stem.js";
import { fold, hyphenJoins, words } from "./text.js";

/** The indexed fields of a rule version, as core's `ftsRow` builds them. */
export interface LexicalFields {
  keywords: string;
  statement: string;
  relations: string;
  quote: string;
  /** Text of the reading fields; absent for an entry that has none (every phase 1 rule). */
  reading?: string;
}

export const FIELD_NAMES = ["keywords", "statement", "relations", "quote", "reading"] as const;

/** Text for the word sub-index. Contract mode keeps the original text (unicode61 folds it). */
export function wordFieldText(text: string, features: LexicalFeatures): string {
  if (!features.normalize) return text;
  const extra = [...hyphenJoins(text), ...specialTokens(text)];
  return [words(text).map((w) => w.folded).join(" "), ...extra].join(" ");
}

/** Tokens of one word for the stem sub-index: stems, compound parts (and their stems). */
export function stemTokensOfWord(lower: string, folded: string, features: LexicalFeatures, extra?: { has(word: string): boolean }): string[] {
  const out: string[] = features.stem ? stems(lower) : [folded];
  if (features.decompound) {
    for (const part of decompound(folded, extra)) {
      if (features.stem) out.push(...stems(part));
      else out.push(part);
    }
  }
  return out;
}

/** Text for the stem sub-index (stems and/or compound parts, codes when normalizing). */
export function stemFieldText(text: string, features: LexicalFeatures): string {
  const tokens: string[] = [];
  for (const w of words(text)) tokens.push(...stemTokensOfWord(w.lower, w.folded, features));
  if (features.normalize) {
    for (const joined of hyphenJoins(text)) tokens.push(...stemTokensOfWord(joined, joined, { ...features, decompound: false }));
    tokens.push(...specialTokens(text));
  }
  return tokens.join(" ");
}

/** Text for the trigram sub-index: all fields folded into one body. */
export function trigramText(fields: LexicalFields): string {
  return FIELD_NAMES.map((f) => fold(fields[f] ?? "")).join(" \n ");
}
