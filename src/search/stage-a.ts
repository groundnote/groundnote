import type { Db } from "../db/connection.js";
import { lexicalIndex } from "../db/fts.js";
import type { LexicalCandidate, LexicalQuery } from "./lexical/index.js";
import type { LexicalOptions } from "./lexical/options.js";
import { VERSION_COLUMNS, type VersionRow } from "./rows.js";

/** One candidate of stage a: the current version of the rule and how the lexical stage found it. */
export interface StageAHit {
  row: VersionRow;
  /** Fusion value, higher is better (section 7.4). */
  score: number;
  /** Section 7.6a; null past the first 50 candidates. */
  coverage: number | null;
  matchedTerms: number | null;
  foundVia: string[];
}

export interface StageAResult {
  terms: string[];
  variants: Record<string, string[]>;
  hits: StageAHit[];
  /** Rules stage a did not return (stage b hits), checked against the same query; `score` 0. */
  explain(seqs: readonly number[]): StageAHit[];
}

export interface StageAQuery {
  text: string | undefined;
  terms: readonly string[] | undefined;
  /** Day the validity weighting looks at (`as_of` or today in the instance zone). */
  day: string;
  includeProposals: boolean;
}

/**
 * Section 7.1–7.4 for one scope: the lexical stage (`search.lexical`) over the `lex_*` tables, at
 * most 200 candidates best first, each joined with its current version. Rejected rules are never in
 * the index.
 */
export function runStageA(db: Db, options: LexicalOptions, query: StageAQuery): StageAResult {
  const lexical: LexicalQuery = { today: query.day, includeProposals: query.includeProposals };
  if (query.text !== undefined) lexical.text = query.text;
  if (query.terms !== undefined) lexical.terms = query.terms;
  const result = lexicalIndex(db, options).search(lexical);
  const withRows = (candidates: readonly LexicalCandidate[]): StageAHit[] => {
    if (candidates.length === 0) return [];
    const seqs = candidates.map((c) => c.seq);
    const rows = db
      .prepare(
        `SELECT ${VERSION_COLUMNS} FROM rule r JOIN current_version c ON c.rule_id = r.id
         WHERE r.seq IN (${seqs.map(() => "?").join(", ")})`,
      )
      .all(...seqs) as VersionRow[];
    const bySeq = new Map(rows.map((row) => [row.seq, row]));
    return candidates.map((c) => {
      const row = bySeq.get(c.seq);
      if (row === undefined) throw new Error(`stage a got seq ${String(c.seq)} without a rule`);
      return { row, score: c.score, coverage: c.coverage, matchedTerms: c.matchedTerms, foundVia: c.foundVia };
    });
  };
  return {
    terms: result.terms,
    variants: result.variants,
    hits: withRows(result.candidates),
    explain: (seqs) => withRows(result.explain(seqs)),
  };
}

/** `rank.a` = the fusion value of stage a, rounded to 4 decimals (higher is better). */
export function rankA(score: number): number {
  return Math.round(score * 10_000) / 10_000 + 0;
}
