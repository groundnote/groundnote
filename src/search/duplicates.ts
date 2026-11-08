import type { Db } from "../db/connection.js";
import { todayIn } from "../domain/time.js";
import { resolveHead, type Visibility } from "./filter.js";
import { buildMatch } from "./fts-query.js";
import type { VersionRow } from "./rows.js";
import type { SearchSettings } from "./search.js";
import { runStageA } from "./stage-a.js";
import { extractTerms } from "./terms.js";
import { variantsFor } from "./variants.js";

export interface DuplicateQuery {
  statement: string;
  keywords: readonly string[];
}

/**
 * FTS match over the terms of statement and keywords and all their variants; `null` when nothing is
 * searchable. Only for rejected-similar (D17, `src/decision/rejected-similar.ts`): rejected rules
 * are never in the lexical index of stage a.
 */
export function duplicateMatch(query: DuplicateQuery, settings: Pick<SearchSettings, "synonyms" | "languages">): string | null {
  const terms = extractTerms({ text: query.statement, terms: query.keywords }, settings.languages);
  return buildMatch([...new Set(terms.flatMap((term) => variantsFor(term, settings.synonyms, settings.languages)))]);
}

/** A possible-duplicate head and the best stage-a coverage of the hits that resolved to it. */
export interface DuplicateCandidate {
  row: VersionRow;
  coverage: number | null;
}

function maxOrNull(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

/** An expired proposal (D393) left the queues: it is no repeat a new proposal of the same quote would contradict. */
function expired(db: Db, row: VersionRow): boolean {
  return row.status === "proposed" && db.prepare("SELECT 1 FROM expired_proposal WHERE rule_id = ? AND version = ?").get(row.rule_id, row.version) !== undefined;
}

/**
 * Stage a over the scope with `text = statement` and `terms = keywords`, proposals included:
 * the heads visible today, in stage-a order, at most `limit` distinct rules, none of `exclude`,
 * each with the best coverage of its hits (docs/approval-modes.md §5.4 `contra-duplicate`).
 */
export function duplicateCandidates(
  db: Db,
  query: DuplicateQuery,
  exclude: readonly string[],
  settings: SearchSettings,
  now: Date,
  limit: number,
): DuplicateCandidate[] {
  const visibility: Visibility = { today: todayIn(settings.zone, now), asOf: null, includeProposals: true };
  const stage = runStageA(db, settings.lexical, {
    text: query.statement,
    terms: query.keywords,
    day: visibility.today,
    includeProposals: true,
  });
  const excluded = new Set<string>(exclude);
  const heads = new Map<string, DuplicateCandidate>();
  for (const hit of stage.hits) {
    const head = resolveHead(db, hit.row, visibility);
    if (head === null || excluded.has(head.rule_id) || expired(db, head)) continue;
    const seen = heads.get(head.rule_id);
    if (seen !== undefined) {
      seen.coverage = maxOrNull(seen.coverage, hit.coverage);
      continue;
    }
    if (heads.size < limit) heads.set(head.rule_id, { row: head, coverage: hit.coverage });
  }
  return [...heads.values()];
}

/** The rows of `duplicateCandidates`. */
export function duplicateHeads(
  db: Db,
  query: DuplicateQuery,
  exclude: readonly string[],
  settings: SearchSettings,
  now: Date,
  limit: number,
): VersionRow[] {
  return duplicateCandidates(db, query, exclude, settings, now, limit).map((c) => c.row);
}
