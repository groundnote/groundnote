import { z } from "zod";
import type { Db } from "../db/connection.js";
import { duplicateCandidates } from "../search/duplicates.js";
import { resolveHead, relationsOf, sharesRelation, type Visibility } from "../search/filter.js";
import { stem } from "../search/lexical/stem.js";
import { VERSION_COLUMNS, type VersionRow } from "../search/rows.js";
import type { SearchSettings } from "../search/search.js";
import { isStopword } from "../search/stopwords.js";
import { tokenize } from "../search/terms.js";
import { ruleRef } from "./ids.js";
import { redactedIds, RULE_NOT_REDACTED } from "./redacted.js";
import { normalizeQuote } from "./quote-check.js";
import type { ProposalRequest } from "./proposal-schemas.js";
import { RuleRef } from "./schemas.js";
import { todayIn } from "./time.js";

export const MAX_POSSIBLE_DUPLICATES = 3;
/** More than the 3 reported, because the floor below drops most of what stage a finds. */
const STAGE_A_CANDIDATES = 10;
const SAME_SOURCE_CANDIDATES = 50;
/** Same statement in other words, with no further evidence needed. */
export const SIMILAR_FLOOR = 0.6;
/** Enough only together with a shared keyword, relation or source. */
export const RELATED_FLOOR = 0.35;
const SAME_BATCH_MS = 6 * 3_600_000;
const MAX_MATCHED_TERMS = 5;

const MatchedOn = z.enum(["same-quote", "same-source", "same-batch", "similar-statement", "shared-keywords", "shared-relation"]);

/** One entry of `possible_duplicates` (architecture §15.4a, D132). */
export const DuplicateReport = z.object({
  ref: RuleRef,
  statement: z.string(),
  status: z.enum(["proposed", "confirmed", "superseded", "rejected"]),
  score: z.number().min(0).max(1),
  matched_on: z.array(MatchedOn).min(1),
  matched_terms: z.array(z.string()).max(MAX_MATCHED_TERMS),
  same_source: z.boolean(),
  same_batch: z.boolean(),
});
export type DuplicateReport = z.infer<typeof DuplicateReport>;

function stemsOf(text: string, languages: SearchSettings["languages"]): Map<string, string> {
  const stems = new Map<string, string>();
  for (const token of tokenize(text)) {
    if (!isStopword(token, languages)) stems.set(stem(token, languages[0] ?? "de"), token);
  }
  return stems;
}

function jaccard(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const common = [...a.keys()].filter((k) => b.has(k)).length;
  return common / (a.size + b.size - common);
}

function keywordsOf(row: VersionRow): Set<string> {
  return new Set((JSON.parse(row.keywords) as string[]).map((k) => k.toLowerCase()));
}

export interface DuplicateContext {
  grantId: string;
  now: Date;
  search: SearchSettings;
}

/**
 * Other rules of the same source: stage a may rank them out, and they are the likeliest repeat. An erased rule keeps its
 * `source_id`, so it is left out before the limit, where it would take the place of a real duplicate (D473).
 */
function sameSourceRows(db: Db, sourceId: string, exclude: string): VersionRow[] {
  return db
    .prepare(
      `SELECT ${VERSION_COLUMNS} FROM rule r JOIN current_version c ON c.rule_id = r.id
       WHERE c.source_id = ? AND r.id <> ? AND ${RULE_NOT_REDACTED}
       ORDER BY r.seq DESC LIMIT ?`,
    )
    .all(sourceId, exclude, SAME_SOURCE_CANDIDATES) as VersionRow[];
}

/**
 * Section 15.4a: only real nearness is reported, best first. Stage a finds candidates over the
 * scope, the same source adds its own, and the floor decides. A rejected rule never appears.
 */
export function reportDuplicates(db: Db, request: ProposalRequest, exclude: string, sourceId: string, context: DuplicateContext): DuplicateReport[] {
  const { search, now } = context;
  const visibility: Visibility = { today: todayIn(search.zone, now), asOf: null, includeProposals: true };
  const candidates = new Map<string, VersionRow>();
  for (const c of duplicateCandidates(db, request, [exclude], search, now, STAGE_A_CANDIDATES)) candidates.set(c.row.rule_id, c.row);
  // As in `duplicateCandidates`: an erased head is no candidate, whether the row is its own or one it superseded (D473).
  const erased = redactedIds(db, "rule");
  for (const row of sameSourceRows(db, sourceId, exclude)) {
    const head = resolveHead(db, row, visibility);
    if (head !== null && head.rule_id !== exclude && !erased.has(head.rule_id)) candidates.set(head.rule_id, head);
  }

  const wanted = stemsOf(request.statement, search.languages);
  const quote = normalizeQuote(request.source.quote);
  const keywords = new Set(request.keywords.map((k) => k.toLowerCase()));
  const reports: DuplicateReport[] = [];
  for (const row of candidates.values()) {
    // The rule this one replaces is the point of the proposal, not a repeat of it.
    if (row.rule_id === request.supersedes) continue;
    const stems = stemsOf(row.statement, search.languages);
    const score = jaccard(wanted, stems);
    const sameQuote = normalizeQuote(row.quote) === quote;
    const sameSource = row.source_id === sourceId;
    const sharedKeyword = [...keywordsOf(row)].some((k) => keywords.has(k));
    const sharedRelation = sharesRelation(request.relations, relationsOf(row));
    const near = sameQuote || score >= SIMILAR_FLOOR || (score >= RELATED_FLOOR && (sharedKeyword || sharedRelation || sameSource));
    if (!near) continue;
    const sameBatch = isOwnRecent(db, row.rule_id, context);
    const matchedOn = MatchedOn.array().parse([
      ...(sameQuote ? ["same-quote"] : []),
      ...(sameSource ? ["same-source"] : []),
      ...(sameBatch ? ["same-batch"] : []),
      ...(score >= RELATED_FLOOR ? ["similar-statement"] : []),
      ...(sharedKeyword ? ["shared-keywords"] : []),
      ...(sharedRelation ? ["shared-relation"] : []),
    ]);
    reports.push({
      ref: ruleRef(row.rule_id, row.version),
      statement: row.statement,
      status: row.status,
      score: Math.round(score * 100) / 100,
      matched_on: matchedOn,
      matched_terms: [...wanted.entries()].filter(([k]) => stems.has(k)).map(([, token]) => token).slice(0, MAX_MATCHED_TERMS),
      same_source: sameSource,
      same_batch: sameBatch,
    });
  }
  const strength = (r: DuplicateReport): number => Number(r.matched_on.includes("same-quote")) + r.score;
  return reports.sort((a, b) => strength(b) - strength(a) || a.ref.localeCompare(b.ref)).slice(0, MAX_POSSIBLE_DUPLICATES);
}

function isOwnRecent(db: Db, ruleId: string, context: DuplicateContext): boolean {
  const rule = db.prepare("SELECT created_by, created_at FROM rule WHERE id = ?").get(ruleId) as { created_by: string; created_at: string } | undefined;
  return rule?.created_by === context.grantId && context.now.getTime() - Date.parse(rule.created_at) <= SAME_BATCH_MS;
}
