import type Database from "better-sqlite3";
import { decompound } from "./decompound.js";
import { stem } from "./stem.js";
import { isStopword } from "./stopwords.js";
import { fold } from "./text.js";

export interface SynonymSuggestion {
  /** Word from the quotes (how people say it). */
  spoken: string;
  /** Word from the rule statements (how the rule says it). */
  written: string;
  /** Confirmed rules where the quote has `spoken` and the statement has `written` but not vice versa. */
  support: number;
  /** Normalized pointwise mutual information over confirmed rules, −1…1. */
  npmi: number;
  /** rowids (rule.seq) of the supporting rules, at most 5. */
  examples: number[];
}

interface Row {
  seq: number;
  statement: string;
  quote: string;
}

function contentStems(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const tok of fold(text).split(/[^\p{L}\p{N}]+/u)) {
    if (tok.length < 4 || /\d/u.test(tok) || isStopword(tok, ["de", "en"])) continue;
    const s = stem(tok, "de");
    if (!out.has(s)) out.set(s, tok);
  }
  return out;
}

/**
 * Suggests synonym pairs learned from confirmed rules: words of the quote that the statement
 * expresses with another word. Suggestions only; nothing is applied until a person adds the pair
 * to the scope's synonym list. Deterministic (sorted by support, npmi, words).
 */
export function suggestSynonyms(
  db: Database.Database,
  options: { minSupport?: number; minNpmi?: number; limit?: number; known?: readonly (readonly string[])[] } = {},
): SynonymSuggestion[] {
  const minSupport = options.minSupport ?? 2;
  const minNpmi = options.minNpmi ?? 0.3;
  const known = new Set(
    (options.known ?? []).flatMap((g) => g.flatMap((a) => g.map((b) => `${stem(fold(a), "de")}|${stem(fold(b), "de")}`))),
  );
  const rows = db
    .prepare(
      `SELECT w.rowid AS seq, w.statement AS statement, w.quote AS quote
       FROM lex_word w JOIN lex_doc d ON d.seq = w.rowid WHERE d.status = 'confirmed' ORDER BY w.rowid`,
    )
    .all() as Row[];
  const n = rows.length;
  const dfSpoken = new Map<string, number>();
  const dfWritten = new Map<string, number>();
  const pairs = new Map<string, { spoken: string; written: string; seqs: number[] }>();
  for (const r of rows) {
    const q = contentStems(r.quote);
    const s = contentStems(r.statement);
    for (const k of q.keys()) dfSpoken.set(k, (dfSpoken.get(k) ?? 0) + 1);
    for (const k of s.keys()) dfWritten.set(k, (dfWritten.get(k) ?? 0) + 1);
    for (const [qs, qw] of q) {
      if (s.has(qs)) continue;
      for (const [ss, sw] of s) {
        if (q.has(ss) || known.has(`${qs}|${ss}`) || sameWord(qw, sw)) continue;
        const key = `${qs}|${ss}`;
        const p = pairs.get(key) ?? { spoken: qw, written: sw, seqs: [] };
        p.seqs.push(r.seq);
        pairs.set(key, p);
      }
    }
  }
  const out: SynonymSuggestion[] = [];
  for (const [key, p] of pairs) {
    if (p.seqs.length < minSupport) continue;
    const [qs = "", ss = ""] = key.split("|");
    const pxy = p.seqs.length / n;
    const px = (dfSpoken.get(qs) ?? 1) / n;
    const py = (dfWritten.get(ss) ?? 1) / n;
    const npmi = pxy >= 1 ? 1 : Math.log(pxy / (px * py)) / -Math.log(pxy);
    if (npmi < minNpmi) continue;
    out.push({ spoken: p.spoken, written: p.written, support: p.seqs.length, npmi: Math.round(npmi * 1000) / 1000, examples: p.seqs.slice(0, 5) });
  }
  out.sort((a, b) => b.support - a.support || b.npmi - a.npmi || a.spoken.localeCompare(b.spoken) || a.written.localeCompare(b.written));
  return out.slice(0, options.limit ?? 50);
}

/** Inflections, derivations and compounds of the same word are not synonyms ("kabel"/"ladekabel"). */
function sameWord(x: string, y: string): boolean {
  // German past participles: "gelöscht" belongs to "löschen"
  const [a, b] = [x, y].map((w) => (w.length > 6 ? w.replace(/^ge/u, "") : w)) as [string, string];
  const n = Math.min(5, a.length, b.length);
  if (a.slice(0, n) === b.slice(0, n)) return true;
  if (a.includes(b) || b.includes(a)) return true;
  return decompound(a).includes(b) || decompound(b).includes(a);
}
