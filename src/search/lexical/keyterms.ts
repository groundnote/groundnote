import { decompound } from "./decompound.js";
import { stem } from "./stem.js";
import { MAIL_WORDS } from "./stopwords.js";
import type { Word } from "./text.js";
import type { Vocabulary } from "./vocabulary.js";

/** Words that occur in more than this share of rules say nothing about a long text. */
const MAX_DF_SHARE = 0.2;
/** Unknown nouns checked for a compound split per text. */
const MAX_UNKNOWN_CHECKS = 12;

/**
 * Picks the key terms of a long text (a whole customer mail): content words without the mail
 * frame, weighted by rarity in the index (IDF), repetition, capitalization (nouns, names) and
 * codes. An unknown noun counts only if it splits into known parts (a compound); its weight is
 * then that of its rarest part. Names and other unknown words drop out, because they cannot match. Codes and units count only if indexed.
 * Returns at most `max` terms, best first, ties by position.
 */
export function keyTerms(
  content: readonly Word[],
  special: readonly string[],
  vocab: Vocabulary,
  max: number,
): string[] {
  const stats = new Map<string, { first: number; tf: number; capitalized: boolean }>();
  content.forEach((w, i) => {
    if (MAIL_WORDS.has(w.folded) || /^\d+$/u.test(w.folded)) return;
    const s = stats.get(w.lower);
    if (s === undefined) stats.set(w.lower, { first: i, tf: 1, capitalized: w.capitalized });
    else {
      s.tf++;
      s.capitalized ||= w.capitalized;
    }
  });
  const scored: { term: string; score: number; first: number }[] = [];
  let checks = 0;
  for (const [term, s] of stats) {
    const folded = term.normalize("NFD").replace(/\p{M}+/gu, "").replace(/ß/g, "ss");
    // unknown words: only nouns are worth the compound/typo check (it costs a vocabulary scan)
    // exact lookups only: a prefix scan over the vocabulary per mail word costs too much
    let df = vocab.words.get(folded) ?? vocab.stems.get(stem(term, "de")) ?? 0;
    if (df === 0 && s.capitalized && checks < MAX_UNKNOWN_CHECKS) {
      checks++;
      df = knownFormDf(folded, vocab);
    }
    if (df === 0) continue;
    if (vocab.docs > 0 && df / vocab.docs > MAX_DF_SHARE) continue;
    const score = vocab.idf(df) * (1 + Math.log(s.tf)) * (s.capitalized ? 1.3 : 1);
    scored.push({ term, score, first: s.first });
  }
  scored.sort((a, b) => b.score - a.score || a.first - b.first);
  const indexed = special.filter((t) => vocab.words.has(t));
  const picked = [...indexed, ...scored.map((s) => s.term)];
  return [...new Set(picked)].slice(0, max);
}

/**
 * Documents of the known form of an unknown word: its rarest compound part. No typo check here:
 * in a mail most unknown nouns are names, and the candidate scan per name costs more than it finds.
 */
function knownFormDf(folded: string, vocab: Vocabulary): number {
  const parts = decompound(folded, vocab.words);
  if (parts.length === 0) return 0;
  const dfs = parts.map((p) => vocab.words.get(p) ?? vocab.stems.get(stem(p, "de")) ?? 0).filter((d) => d > 0);
  return dfs.length === parts.length ? Math.min(...dfs) : 0;
}
