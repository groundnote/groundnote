import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { Config, SearchOrder } from "../config/file.js";
import type { Db } from "../db/connection.js";
import type { GrantKind } from "../db/ops-store.js";
import { ruleRef, sourceRef } from "../domain/ids.js";
import { detailEntities } from "../domain/kinds/details.js";
import { entityRef } from "../graph/ids.js";
import { currentResolver } from "../identity/current.js";
import { tombstoneOf } from "../domain/redacted.js";
import { todayIn } from "../domain/time.js";
import { buildBundle, type HeadHit } from "./bundle.js";
import { hasRelation, resolveHead, targetDay, type Visibility } from "./filter.js";
import { linkedEntities, selfAndAncestors, type GraphView } from "./graph-links.js";
import type { LexicalOptions } from "./lexical/options.js";
import { notConnected } from "../knowledge/connected.js";
import { coverageOf, coverageRank, verdictCeiling, type RelevanceThresholds } from "../knowledge/coverage.js";
import type { Channel as ConnectedChannel, LiveEntry } from "../contracts/output.js";
import type { Logger } from "../log.js";
import { currentVersionsNotRejected, type VersionRow } from "./rows.js";
import { isPassageHead, type Abstained, type Bundle, type SearchRequest, type SearchResponse, type StageState } from "./schemas.js";
import { rrf } from "./fusion.js";
import { dateWeight, queryWindows } from "./query-dates.js";
import { buildPassageBundle, passageStands, type PassageCheckState, type PassageHeadHit } from "./passage-bundle.js";
import { EMPTY_POOL, passageCandidate, passagePool, passagesWanted, RERANK_PASSAGES, type PassageHit, type PassagePool } from "./passage-search.js";
import type { StageCAdmission } from "./rerank/probe.js";
import { COVERAGE_CANDIDATES, passageForJudge, RERANK_CANDIDATES } from "./rerank/stage-c.js";
import { SEMANTIC_DEADLINE_MS } from "./semantic/stage-b.js";
import { errorFields, STAGE_OFF, type Candidate, type PassageCandidate, type PassageOutcome, type SearchStage, type StageInput, type StageOutcome, type StageQuery, type StageRequest } from "./stage.js";
import { rankA, runStageA, type StageAHit, type StageAResult } from "./stage-a.js";
import type { Language } from "./stopwords.js";
import { heldFromDefaultView } from "../trust/level.js";

/** The search part of `groundnote.json` plus the recheck interval. */
export interface SearchSettings {
  zone: string;
  synonyms: readonly (readonly string[])[];
  languages: readonly Language[];
  recheckAfterDays: number;
  /** `graph.proposed_min_confidence` (docs/graph.md §7); null: only confirmed proposed links count. */
  proposedMinConfidence: number | null;
  /** `search.lexical`, with `search.synonyms` and `search.languages` folded in (section 7). */
  lexical: LexicalOptions;
}

/** What `search()` needs on top: `search.min_coverage` of `groundnote.json` (section 7.6a, 0 = off). */
export interface SearchRunSettings extends SearchSettings {
  minCoverage: number;
}

export interface ScopeOpener {
  open(scope: string): Db;
}

/** Stage c also names its time limit (`reranker.timeout_ms`), from which `search()` sets its deadline. */
export interface RerankSearchStage extends SearchStage {
  readonly timeoutMs: number;
  /** `"pool"`: the heads stage c keeps in the scope stand in a+b order (stages-b-c.md §17); absent counts as `"reranker"`. */
  orderOf?(scope: string): SearchOrder;
  /** Which heads stage c is given; `"visible"` only under the measurement's probe (stages-b-c.md §18). Absent counts as `"decided"`. */
  admission?(): StageCAdmission;
  /** The coverage verdict over the kept heads of one scope; null when none was given. */
  cover?(input: { query: StageQuery; grantId: string; scope: string; db: Db; candidates: readonly Candidate[]; deadline: number; signal: AbortSignal }): Promise<number | null>;
}

export interface SearchStages {
  b: SearchStage | null;
  c: RerankSearchStage | null;
}

export const NO_STAGES: SearchStages = Object.freeze({ b: null, c: null });

/** A passage head the check before quoting asks about (D408): its scope, its source and the feeder that stored it. */
export interface PassageCheckHead {
  scope: string;
  sourceId: string;
  feeder: string;
}

/**
 * The answer of the check for one head. `unchecked` only as `settling`: Notion answered, but the stored read is too
 * close to the edit to confirm (D322); every other `unchecked` only the search decides.
 */
export type PassageCheckResult = Exclude<PassageCheckState, { state: "unchecked" }> | { state: "unchecked"; reason: "settling" };

/**
 * The check before quoting (D408): asks the foreign system whether the first `limit` passage heads of an
 * answer changed since they were read. One result per head in the same order; never throws. `signal` aborts
 * after `timeoutMs`; by then the port answers on its own, every head it has no answer for as `failed: timeout`.
 * The search waits {@link CHECK_GRACE_MS} longer before it takes every head as `timeout` itself.
 */
export interface PassageCheck {
  readonly limit: number;
  readonly timeoutMs: number;
  check(heads: readonly PassageCheckHead[], signal: AbortSignal): Promise<PassageCheckResult[]>;
}

/** What an answer says beyond its bundles (docs/memory.md §9). */
export interface SearchOutput {
  thresholds: RelevanceThresholds;
  notConnected(scopes: readonly string[]): ConnectedChannel[];
  live(scope: string, entities: readonly string[]): Promise<LiveEntry[]>;
  /** Absent: no passage head is checked (`unchecked: off`), as in the quality gate and the eval harness. */
  check?: PassageCheck;
}

/** Only for a caller with no config of its own, the eval harness: no channel and no live hint is claimed. */
const NO_OUTPUT: SearchOutput = {
  thresholds: { relevance_conversation: 0.3, relevance_proactive: 0.5 },
  notConnected: () => [],
  live: () => Promise.resolve([]),
};

/**
 * The output of a configured instance: thresholds from `memory.output`, the channels the config does not
 * read. Live hints need the identity and link ports, which only the integration holds; without them none is claimed.
 */
export function searchOutputOf(config: Pick<Config, "feeders" | "connectors" | "scopes" | "memory">, live: SearchOutput["live"] = () => Promise.resolve([]), check?: PassageCheck): SearchOutput {
  return { thresholds: config.memory.output, notConnected: (scopes) => notConnected(config, scopes), live, ...(check === undefined ? {} : { check }) };
}

export interface SearchDeps {
  scopes: ScopeOpener;
  settings: SearchRunSettings;
  stages: SearchStages;
  now: () => Date;
  newId?: () => string;
  /** Clock of the stage deadlines, in ms; `performance.now` by default. */
  monotonic?: () => number;
  /** Errors of stages b and c that end in `failed: internal error` (class and code only). */
  log: Logger;
  output?: SearchOutput;
  /**
   * How many bundles of the answer the caller delivers, from the front (stages-b-c.md §17.10): the MCP tool's size cap.
   * Coverage and the JEV verdict are assessed on those only. Absent: all, as for HTTP.
   */
  delivered?: (answer: SearchResponse) => number;
}

export type Channel = "mcp" | "api" | "approval" | "proactive" | "task";

/** Who searches; the scope-check pipeline (section 5.2) has already admitted every scope. */
export interface SearchCaller {
  grantId: string;
  /** Only a person or a service starts the check before quoting; any other kind leaves the foreign system alone (§5.4). Stage c reads the agents' cap (D435) from `grantId`, not from here. */
  kind: GrantKind;
  channel: Channel;
}

/** A head of one scope before bundling: an entry, or a passage with the other hits of its page (D404). */
type ScopedHit = { scope: string; db: Db; hit: HeadHit } | { scope: string; db: Db; passage: PassageHeadHit; others: readonly PassageHit[] };

type ScopeHead = { hit: HeadHit } | { passage: PassageHeadHit };

/** The deduplicated heads of one scope in pool order, and the best coverage of all of them. */
interface ScopeCandidates {
  candidates: Merged[];
  best: number | null;
}

interface Merged {
  row: VersionRow;
  /** Stage a fusion value; null for a hit only stage b found. */
  score: number | null;
  rankB: number | null;
  rankRrf: number | null;
  coverage: number | null;
  matchedTerms: number | null;
  foundVia: Set<string>;
}

/** A pool entry before head resolution: the stage-a hit (or the b-only hit) with its b and RRF values. */
interface PoolHit {
  hit: StageAHit;
  lexical: boolean;
  cosine: number | null;
  rrf: number | null;
}

/** `rank.b`: cosine, 4 decimals; `rank.rrf`: RRF sum, 6 decimals (docs/search/stages-b-c.md §7). */
function round(value: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(value * f) / f + 0;
}

/**
 * The pool of one scope (§7): every stage-a hit stays (recall floor); stage-b neighbours are added,
 * b-only ones checked against the query by stage a (`coverage`, `found_via` + `semantic`). Order by
 * RRF over the a and b lists when b ran, else the stage-a value; each times `weight` (the date of the query, §7.4).
 */
function pool(stage: StageAResult, outcome: StageOutcome, weight: (row: VersionRow) => number): PoolHit[] {
  if (outcome.state !== "ran") return byWeighted(stage.hits.map((hit) => ({ hit, lexical: true, cosine: null, rrf: null })), (e) => e.hit.score * weight(e.hit.row));
  const bySeq = new Map<number, Candidate>(outcome.candidates.map((c) => [c.seq, c]));
  const aSeqs = stage.hits.map((h) => h.row.seq);
  const bSeqs = outcome.candidates.map((c) => c.seq);
  const inA = new Set(aSeqs);
  const extra = stage.explain(bSeqs.filter((seq) => !inA.has(seq))).map((hit) => ({ ...hit, foundVia: [...hit.foundVia, "semantic"] }));
  const fused = rrf([aSeqs, bSeqs]);
  const entries: PoolHit[] = [
    ...stage.hits.map((hit) => ({ hit, lexical: true, cosine: bySeq.get(hit.row.seq)?.score ?? null, rrf: fused.get(hit.row.seq) ?? 0 })),
    ...extra.map((hit) => ({ hit, lexical: false, cosine: bySeq.get(hit.row.seq)?.score ?? null, rrf: fused.get(hit.row.seq) ?? 0 })),
  ];
  return byWeighted(entries, (e) => (e.rrf ?? 0) * weight(e.hit.row));
}

/** Best value first; ties keep the order they came in. */
function byWeighted(entries: PoolHit[], value: (entry: PoolHit) => number): PoolHit[] {
  return entries
    .map((entry, i) => ({ entry, i, v: value(entry) }))
    .sort((x, y) => y.v - x.v || x.i - y.i)
    .map(({ entry }) => entry);
}

function maxOrNull(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

/**
 * Section 7.5 for one scope: pool hits → visible head → relation → entity (docs/graph.md §11) → dedupe (best fusion value,
 * union of `found_via`).
 */
function scopeCandidates(db: Db, hits: readonly PoolHit[], request: SearchRequest, visibility: Visibility, view: GraphView): ScopeCandidates {
  const best = new Map<string, Merged>();
  // Entities read as what they stand for now, the asked one included: a merge leaves `details` as written (docs/memory.md §4).
  const current = currentResolver(db);
  const idOf = (ref: string): string => current(ref).slice("entity/".length);
  const wanted = request.entity === undefined ? null : selfAndAncestors(db, [idOf(entityRef(request.entity))]);
  const named = (head: VersionRow): string[] => [
    ...linkedEntities(db, head.rule_id, view).map((e) => e.id),
    ...detailEntities(head.kind, head.details === null ? null : JSON.parse(head.details)).map(idOf),
  ];
  for (const { hit, lexical, cosine, rrf: fused } of hits) {
    const head = resolveHead(db, hit.row, visibility);
    if (head === null) continue;
    if (request.kinds !== undefined && !request.kinds.includes(head.kind)) continue;
    if (request.relation !== undefined && !hasRelation(head, request.relation)) continue;
    if (wanted !== null && !named(head).some((id) => wanted.has(id))) continue;
    const seen = best.get(head.rule_id);
    if (seen === undefined) {
      best.set(head.rule_id, {
        row: head,
        score: lexical ? hit.score : null,
        rankB: cosine,
        rankRrf: fused,
        coverage: hit.coverage,
        matchedTerms: hit.matchedTerms,
        foundVia: new Set(hit.foundVia),
      });
      continue;
    }
    for (const v of hit.foundVia) seen.foundVia.add(v);
    seen.coverage = maxOrNull(seen.coverage, hit.coverage);
    seen.matchedTerms = maxOrNull(seen.matchedTerms, hit.matchedTerms);
    seen.score ??= lexical ? hit.score : null;
    seen.rankB = maxOrNull(seen.rankB, cosine);
  }
  const candidates = [...best.values()];
  const top = candidates.length === 0 ? null : Math.max(...candidates.map((c) => c.coverage ?? 0));
  return { candidates, best: top };
}

/** Proposals never go to the external reranker (§7): only decided heads leave the instance. */
function rerankable(candidate: Merged): boolean {
  return candidate.row.status === "confirmed" || candidate.row.status === "superseded";
}

/**
 * The heads stage c is given: rule 12 ({@link rerankable}) unless the measurement's probe admits every visible head
 * (stages-b-c.md §18). One test for the three places that ask it, so the probe cannot widen one and not the others.
 */
function admitted(stageC: RerankSearchStage | null): (candidate: Merged) => boolean {
  return stageC?.admission?.() === "visible" ? () => true : rerankable;
}

function stageQuery(request: SearchRequest, channel: Channel): StageQuery {
  return {
    text: request.text,
    terms: request.terms ?? [],
    variants: {},
    includeProposals: request.include_proposals !== false,
    proactive: channel === "proactive" || request.purpose === "message",
  };
}

/**
 * The heads of one scope (section 7.6a, §14.3): where stage c ran, its scored heads in its order (threshold
 * already applied, `min_coverage` does not), then the proposal heads it never saw in a+b order as a+b would keep
 * them; otherwise `min_coverage` (only when > 0). `keepWeak`: stage c ran on this scope and put every head below
 * its threshold, and the search serves a message; the best a+b head then stays, marked weak (Q10).
 */
function scopeHeads(candidates: readonly Merged[], reranked: readonly Candidate[] | null, minCoverage: number, keepWeak: boolean, admit: (candidate: Merged) => boolean): HeadHit[] {
  const bySeq = new Map(candidates.map((c) => [c.row.seq, c]));
  const covered = (c: Merged): boolean => minCoverage === 0 || (c.coverage ?? 0) >= minCoverage;
  const best = keepWeak ? candidates.find((c) => admit(c) && covered(c)) : undefined;
  const kept: { merged: Merged; reranker: number | null; weak?: true }[] =
    reranked === null
      ? candidates.filter(covered).map((merged) => ({ merged, reranker: null }))
      : [
          ...(best === undefined ? [] : [{ merged: best, reranker: null, weak: true as const }]),
          ...reranked.flatMap((r) => {
            const merged = bySeq.get(r.seq);
            return merged === undefined ? [] : [{ merged, reranker: r.score }];
          }),
          ...candidates.filter((c) => !admit(c) && covered(c)).map((merged) => ({ merged, reranker: null })),
        ];
  return kept.map(({ merged: c, reranker, weak }) => ({
    row: c.row,
    rankA: c.score === null ? null : rankA(c.score),
    rankB: c.rankB === null ? null : round(c.rankB, 4),
    rankRrf: c.rankRrf === null ? null : round(c.rankRrf, 6),
    rankReranker: reranker === null ? null : round(reranker, 3),
    foundVia: [...c.foundVia].sort(),
    coverage: c.coverage,
    matchedTerms: c.matchedTerms,
    ...(weak === undefined ? {} : { weak }),
  }));
}

/**
 * The passage heads of one scope (D404): where stage c ran, the ones it kept in its order with their
 * score, then those it was never sent (a secret in the text, D406) in pool order as `min_coverage` keeps
 * them, like proposals; otherwise every page's best passage that `min_coverage` keeps, in pool order.
 */
function passageHeads(pool: PassagePool, reranked: readonly { seq: number; score: number }[] | undefined, withheld: ReadonlySet<number>, minCoverage: number): PassageHeadHit[] {
  const head = (hit: PassageHit, reranker: number | null): PassageHeadHit => ({
    hit,
    rankA: hit.score === null ? null : rankA(hit.score),
    rankB: hit.rankB === null ? null : round(hit.rankB, 4),
    rankRrf: hit.rankRrf === null ? null : round(hit.rankRrf, 6),
    rankReranker: reranker === null ? null : round(reranker, 3),
  });
  const covered = (h: PassageHit): boolean => minCoverage === 0 || (h.coverage ?? 0) >= minCoverage;
  if (reranked !== undefined) {
    const bySeq = new Map(pool.heads.map((h) => [h.seq, h]));
    const scored = reranked.flatMap((r) => {
      const hit = bySeq.get(r.seq);
      return hit === undefined ? [] : [head(hit, r.score)];
    });
    return [...scored, ...pool.heads.filter((h) => withheld.has(h.seq) && covered(h)).map((h) => head(h, null))];
  }
  return pool.heads.filter(covered).map((h) => head(h, null));
}

/**
 * Entries and passages of one scope in one list (D404). Where stage c scored both, by its score (a weak
 * head first, proposals it never saw last); otherwise by position in turn, the entry first, which is
 * RRF over the two lists. A scope without passages keeps its order.
 */
function mergeHeads(rules: readonly HeadHit[], passages: readonly PassageHeadHit[], scored: boolean): ScopeHead[] {
  if (passages.length === 0) return rules.map((hit) => ({ hit }));
  if (!scored) return interleave<ScopeHead>([rules.map((hit) => ({ hit })), passages.map((passage) => ({ passage }))], rules.length + passages.length);
  const key = (h: ScopeHead): number => ("hit" in h ? (h.hit.weak === true ? Infinity : (h.hit.rankReranker ?? -1)) : (h.passage.rankReranker ?? -1));
  const all: ScopeHead[] = [...rules.map((hit) => ({ hit })), ...passages.map((passage) => ({ passage }))];
  const position = new Map(all.map((h, i) => [h, i]));
  return all.sort((x, y) => key(y) - key(x) || (position.get(x) ?? 0) - (position.get(y) ?? 0));
}

/**
 * §17.3: the heads of one scope in the order stages a and b gave them, for `search_order: "pool"`. Entries by
 * their position in the candidates, passages by theirs in the passage pool, the two in turn as in an answer
 * without stage c (`mergeHeads(…, false)`). Same heads in, same heads out: the weak head of Q10 keeps its flag
 * where the pool puts it.
 */
function inPoolOrder(heads: readonly ScopeHead[], candidates: readonly Merged[], pool: PassagePool): ScopeHead[] {
  const ruleAt = new Map(candidates.map((c, i) => [c.row.seq, i]));
  const passageAt = new Map(pool.heads.map((h, i) => [h.seq, i]));
  const at = (h: ScopeHead): number => ("hit" in h ? ruleAt.get(h.hit.row.seq) : passageAt.get(h.passage.hit.seq)) ?? Number.MAX_SAFE_INTEGER;
  const byPosition = (list: ScopeHead[]): ScopeHead[] => list.sort((x, y) => at(x) - at(y));
  const rules = byPosition(heads.filter((h) => "hit" in h));
  const passages = byPosition(heads.filter((h) => !("hit" in h)));
  return interleave([rules, passages], heads.length);
}

/**
 * Section 7.6a: why a response without bundles is empty; null when it has bundles. Candidates that
 * only stage c's threshold removed (§14.2) abstain with `below-reranker-threshold`.
 */
function abstention(bundles: number, best: number | null, minCoverage: number, belowThreshold: boolean): Abstained | null {
  if (bundles > 0) return null;
  if (best === null) return { reason: "no-candidate", best_coverage: null, min_coverage: minCoverage };
  if (belowThreshold) return { reason: "below-reranker-threshold", best_coverage: best, min_coverage: minCoverage };
  return { reason: "below-min-coverage", best_coverage: best, min_coverage: minCoverage };
}

/** Section 7.1: the terms of all scopes in first-seen order, variants merged per term. */
function mergeQueries(stages: readonly StageAResult[]): { terms: string[]; variants: Record<string, string[]> } {
  const terms = [...new Set(stages.flatMap((s) => s.terms))];
  const variants = new Map<string, Set<string>>();
  for (const stage of stages) {
    for (const [term, list] of Object.entries(stage.variants)) {
      const merged = variants.get(term) ?? new Set<string>();
      for (const v of list) merged.add(v);
      variants.set(term, merged);
    }
  }
  return { terms, variants: Object.fromEntries([...variants].map(([term, set]) => [term, [...set]])) };
}

/** Section 7.7: interleave by per-scope position, ties in request order; `limit` bundles in total. */
function interleave<T>(lists: readonly (readonly T[])[], limit: number): T[] {
  const out: T[] = [];
  const longest = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < longest && out.length < limit; i += 1) {
    for (const list of lists) {
      const item = list[i];
      if (item !== undefined && out.length < limit) out.push(item);
    }
  }
  return out;
}

/** One stage in one scope, with the time it took. */
interface ScopeStage {
  scope: string;
  state: StageState;
}

/**
 * Cross-scope view of one stage (§7): `ran` if it ran in any scope, else `skipped` if a scope stopped it for
 * another, else the first scope's state;
 * the longest duration; the common reason when all scopes agree, else `<scope>: <reason>; …` in
 * request order.
 */
export function aggregateStage(perScope: readonly ScopeStage[]): StageState {
  const first = perScope[0];
  if (first === undefined) return { ...STAGE_OFF };
  const decisive = perScope.find((s) => s.state.state === "ran") ?? perScope.find((s) => s.state.state === "skipped") ?? first;
  const durations = perScope.flatMap((s) => (s.state.duration_ms === null ? [] : [s.state.duration_ms]));
  const reasons = new Set(perScope.map((s) => s.state.reason));
  const reason =
    reasons.size === 1
      ? first.state.reason
      : perScope.flatMap((s) => (s.state.reason === null ? [] : [`${s.scope}: ${s.state.reason}`])).join("; ");
  return {
    state: decisive.state.state,
    duration_ms: durations.length === 0 ? null : Math.max(...durations),
    reason,
  };
}

function stageState(outcome: StageOutcome, durationMs: number): StageState {
  return { state: outcome.state, duration_ms: Math.round(durationMs), reason: outcome.reason };
}

/** Stage b over the passages of one scope; an error it did not turn into an outcome leaves stage a's passages. */
async function guardedPassages(log: Logger, scope: string, request: StageRequest, db: Db): Promise<PassageOutcome | null> {
  if (request.passages === undefined) return null;
  try {
    return await request.passages({ scope, db });
  } catch (error) {
    log.error("search-stage-error", { stage: "b", scope, ...errorFields(error) });
    return { state: "failed", reason: "internal error" };
  }
}

/** The stage-b state of a scope with what its passages add: their reason after the rules', marked. */
function withPassages(state: StageState, passages: PassageOutcome | null): StageState {
  const reason = passages?.reason ?? null;
  // a stage that could not start gives rules and passages the same reason: say it once
  if (reason === null || reason === state.reason) return state;
  const note = `passages: ${reason}`;
  return { ...state, reason: state.reason === null ? note : `${state.reason}; ${note}` };
}

/**
 * One stage run for one scope; an error the stage did not turn into an outcome (SQLITE_BUSY, a
 * broken index) is `failed: internal error`, so the scope keeps what the earlier stages found.
 */
async function guarded(log: Logger, stage: "b" | "c", scope: string, request: StageRequest, input: StageInput): Promise<StageOutcome> {
  try {
    return await request.run(input);
  } catch (error) {
    log.error("search-stage-error", { stage, scope, ...errorFields(error) });
    return { state: "failed", reason: "internal error" };
  }
}

/**
 * The offered passage heads that must not reach stage c because their text holds a secret (D406), counted
 * in the log. A scan that fails withholds every offered passage: nothing unscanned leaves, and a+b keep them.
 */
function withheldPassages(log: Logger, scope: string, db: Db, offered: readonly PassageCandidate[]): Set<number> {
  let withheld: Set<number>;
  try {
    withheld = new Set(
      offered
        .filter((p) => {
          const judged = passageForJudge(db, p);
          return "withheld" in judged && judged.withheld === "secret";
        })
        .map((p) => p.seq),
    );
  } catch (error) {
    log.error("search-stage-error", { stage: "c", scope, ...errorFields(error) });
    return new Set(offered.map((p) => p.seq));
  }
  if (withheld.size > 0) log.warn("reranker-passages-withheld", { scope, count: withheld.size, reason: "secret" });
  return withheld;
}

interface CRun {
  /** null: stage c did not run in this scope (off, not-allowed, skipped). */
  outcome: StageOutcome | null;
  state: StageState;
  /** Passage heads kept from stage c because their text holds a secret (`seq`, D406). */
  withheld?: ReadonlySet<number>;
}

/**
 * Stage c over the heads of every scope of the search (§7), in parallel: the first
 * {@link RERANK_CANDIDATES} confirmed or superseded heads in pool order. All or nothing: the query names
 * what it is about, whichever scope's heads go with it, so one scope that does not allow the reranker
 * keeps the query from the provider for all of them. A stage-c outcome other than `ran` leaves that
 * scope exactly as stages a and b left it.
 */
async function runStageC(
  deps: SearchDeps,
  monotonic: () => number,
  request: SearchRequest,
  caller: SearchCaller,
  results: readonly { scope: string; db: Db; result: ScopeCandidates; passages: PassagePool }[],
): Promise<CRun[]> {
  const stageC = deps.stages.c;
  const availability = results.map(({ scope }) => (stageC === null ? { ...STAGE_OFF } : stageC.availability(scope)));
  if (stageC === null || availability.every((a) => a !== null)) {
    return availability.map((a) => ({ outcome: null, state: a ?? { ...STAGE_OFF } }));
  }
  if (availability.some((a) => a !== null)) {
    return availability.map((a) => ({ outcome: null, state: a ?? { state: "skipped", duration_ms: null, reason: "another scope of this search does not allow the reranker" } }));
  }
  const controller = new AbortController();
  const started = monotonic();
  const cRequest = stageC.start({
    query: stageQuery(request, caller.channel),
    grantId: caller.grantId,
    deadline: started + stageC.timeoutMs,
    signal: controller.signal,
  });
  try {
    return await Promise.all(
      results.map(async ({ scope, db, result, passages }): Promise<CRun> => {
        const candidates: Candidate[] = result.candidates
          .filter(admitted(stageC))
          .slice(0, RERANK_CANDIDATES)
          .map((c) => ({ scope, ruleId: c.row.rule_id, seq: c.row.seq, version: c.row.version, score: c.rankRrf ?? c.score ?? 0 }));
        const offered = passages.heads.slice(0, RERANK_PASSAGES).map((h) => passageCandidate(scope, h));
        const withheld = withheldPassages(deps.log, scope, db, offered);
        const heads = offered.filter((p) => !withheld.has(p.seq));
        const outcome = await guarded(deps.log, "c", scope, cRequest, { scope, db, candidates, ...(heads.length === 0 ? {} : { passages: heads }) });
        return { outcome, state: stageState(outcome, monotonic() - started), withheld };
      }),
    );
  } finally {
    controller.abort();
  }
}

/**
 * The coverage verdict (J1) per scope where stage c kept heads, after stage c so it reads what the answer
 * keeps, with a time limit of its own. Several scopes: the best verdict, as any of them can answer.
 * Absent on a failure, which leaves the score's claim as it is.
 */
async function coverageVerdict(deps: SearchDeps, monotonic: () => number, request: SearchRequest, caller: SearchCaller, kept: readonly { scope: string; db: Db; candidates: readonly Candidate[] }[]): Promise<(number | null)[]> {
  const stageC = deps.stages.c;
  if (stageC?.cover === undefined) return kept.map(() => null);
  const query = stageQuery(request, caller.channel);
  const controller = new AbortController();
  const deadline = monotonic() + stageC.timeoutMs;
  try {
    return await Promise.all(
      kept.map(async ({ scope, db, candidates }) => {
        try {
          return (await stageC.cover?.({ query, grantId: caller.grantId, scope, db, candidates, deadline, signal: controller.signal })) ?? null;
        } catch (error) {
          deps.log.error("search-stage-error", { stage: "c", scope, ...errorFields(error) });
          return null;
        }
      }),
    );
  } finally {
    controller.abort();
  }
}

/** The verdict given in any scope that allows the most (D332); null when none was. A void one allows `partial` at most (S4). */
function bestVerdict(verdicts: readonly { verdict: number; voided: boolean }[]): { verdict: number; voided: boolean } | null {
  const allows = (v: { verdict: number; voided: boolean }): number => coverageRank(verdictCeiling(v.verdict, v.voided));
  return verdicts.reduce<{ verdict: number; voided: boolean } | null>((best, v) => (best === null || allows(v) > allows(best) ? v : best), null);
}

/** The key of a passage head within one answer: one head per page and scope. */
function passageKey(scope: string, sourceId: string): string {
  return `${scope}\u0000${sourceId}`;
}

interface CheckRun {
  /** By {@link passageKey}; every passage head of the answer has one. */
  states: ReadonlyMap<string, PassageCheckState>;
  byScope: ScopeStage[];
}

const NO_CHECK: StageState = Object.freeze({ state: "off", duration_ms: null, reason: "not available" });

/**
 * How long past `timeoutMs` the search waits for the port. The port answers by `timeoutMs` on its own, keeping
 * the heads it settled in time; were the net to fire with the port's signal, it could overtake that answer and
 * drop those heads. It only catches a port that breaks its contract.
 */
const CHECK_GRACE_MS = 100;

/**
 * Resolves to `timeout` for every head {@link CHECK_GRACE_MS} after `signal` aborts, so a port that ignores its own
 * cannot hold the answer. The grace starts at the abort: a deadline of its own fell due in the same timer pass as
 * the port's once the event loop stalled past both, and could run first and overtake the port's answer. Once
 * `settled` aborts, it leaves `signal` and clears its timer, so a port that answered holds nothing open.
 */
function untilAborted(signal: AbortSignal, settled: AbortSignal, heads: number): Promise<PassageCheckResult[]> {
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const done = (): void => {
      resolve(Array.from({ length: heads }, () => ({ state: "failed", reason: "timeout" }) as const));
    };
    const grace = (): void => {
      timer = setTimeout(done, CHECK_GRACE_MS);
    };
    settled.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
      },
      { once: true },
    );
    if (signal.aborted) grace();
    else signal.addEventListener("abort", grace, { once: true, signal: settled });
  });
}

/** The stage state of one scope from the results of its heads: `ran` with one answer, else the most frequent failure. */
function checkState(results: readonly PassageCheckResult[], durationMs: number): StageState {
  if (results.length === 0) return { state: "skipped", duration_ms: null, reason: "no passage head to check" };
  if (results.some((r) => r.state !== "failed")) return { state: "ran", duration_ms: durationMs, reason: null };
  const counts = new Map<string, number>();
  for (const r of results) if (r.state === "failed") counts.set(r.reason, (counts.get(r.reason) ?? 0) + 1);
  const [code] = [...counts].reduce((best, next) => (next[1] > best[1] ? next : best));
  return { state: code === "budget" ? "budget" : "failed", duration_ms: durationMs, reason: code };
}

/**
 * The check before quoting (D408) over the first `limit` passage heads of the answer, in answer order over
 * every scope, within the port's time limit; the other heads stay `unchecked: beyond-limit`. No port,
 * `limit` 0 or a caller that is neither a person nor a service: `off`; a search for a message is never checked.
 */
async function runCheck(output: SearchOutput, monotonic: () => number, scopes: readonly string[], chosen: readonly ScopedHit[], caller: SearchCaller, proactive: boolean): Promise<CheckRun> {
  const passages = chosen.flatMap((h) => ("hit" in h ? [] : [h]));
  const all = (reason: "off" | "proactive", state: StageState): CheckRun => ({
    states: new Map(passages.map((h) => [passageKey(h.scope, h.passage.hit.sourceId), { state: "unchecked", reason }])),
    byScope: scopes.map((scope) => ({ scope, state })),
  });
  const port = output.check;
  if (port === undefined) return all("off", NO_CHECK);
  if (port.limit === 0) return all("off", { ...STAGE_OFF });
  // The check spends the connector's shared token and budget and queues pages in the ops DB: an agent does neither.
  if (caller.kind !== "person" && caller.kind !== "service") return all("off", { state: "off", duration_ms: null, reason: "only for a person or a service" });
  if (proactive) return all("proactive", { state: "skipped", duration_ms: null, reason: "a search for a message is not checked" });
  const asked = passages.slice(0, port.limit);
  const heads = asked.map((h) => ({ scope: h.scope, sourceId: h.passage.hit.sourceId, feeder: (h.db.prepare("SELECT feeder FROM source WHERE id = ?").pluck().get(h.passage.hit.sourceId) as string | undefined) ?? "" }));
  const started = monotonic();
  const signal = AbortSignal.timeout(port.timeoutMs);
  const settled = new AbortController();
  const answered =
    heads.length === 0
      ? []
      : await Promise.race([port.check(heads, signal), untilAborted(signal, settled.signal, heads.length)]).finally(() => {
          settled.abort();
        });
  const results = heads.map((_h, i): PassageCheckResult => answered[i] ?? { state: "failed", reason: "internal" });
  const durationMs = Math.round(monotonic() - started);
  const states = new Map<string, PassageCheckState>(passages.map((h) => [passageKey(h.scope, h.passage.hit.sourceId), { state: "unchecked", reason: "beyond-limit" }]));
  heads.forEach((head, i) => {
    const result = results[i];
    if (result !== undefined) states.set(passageKey(head.scope, head.sourceId), result);
  });
  return { states, byScope: scopes.map((scope) => ({ scope, state: checkState(results.filter((_r, i) => heads[i]?.scope === scope), durationMs) })) };
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * `POST /v1/search` and the MCP search tool: stage a over every requested scope (each file opened
 * separately, merged in code), stages b and c where they may run, bundles, and one `search_log` row per
 * scope (hash, never the text). Stage b or c not running is never an error: its state and reason are
 * part of the answer.
 */
export async function search(deps: SearchDeps, caller: SearchCaller, request: SearchRequest): Promise<SearchResponse> {
  const searchId = (deps.newId ?? randomUUID)();
  const now = deps.now();
  const { settings } = deps;
  const monotonic = deps.monotonic ?? (() => performance.now());
  const scopes = [...new Set(request.scopes)];
  const opened = scopes.map((scope) => ({ scope, db: deps.scopes.open(scope) }));

  const stageB = deps.stages.b;
  const bAvailability = opened.map(({ scope }) => (stageB === null ? { ...STAGE_OFF } : stageB.availability(scope)));
  const controller = new AbortController();
  const bStarted = monotonic();
  // started before stage a, so the query embedding (native threads) runs while stage a runs
  const bRequest =
    stageB === null || bAvailability.every((a) => a !== null)
      ? null
      : stageB.start({
          query: stageQuery(request, caller.channel),
          grantId: caller.grantId,
          deadline: bStarted + SEMANTIC_DEADLINE_MS,
          signal: controller.signal,
        });

  const started = performance.now();
  const visibility: Visibility = {
    today: todayIn(settings.zone, now),
    asOf: request.as_of,
    includeProposals: request.include_proposals !== false,
  };
  // The default view keeps out what §17.2 holds for a person; an explicit `include_proposals` decides alone.
  const visibleIn = (db: Db): Visibility =>
    request.include_proposals === undefined ? { ...visibility, held: (row) => heldFromDefaultView(db, row.rule_id, row.version) } : visibility;
  // A proposal is shown only as a head, where it carries `trust` and its marker line; group entries and `related` carry
  // neither, so they name decided rules only (§17.2 "Marking").
  const groupVisibility: Visibility = { ...visibility, includeProposals: false };
  const lexical = opened.map(({ scope, db }) => ({
    scope,
    db,
    stage: runStageA(db, settings.lexical, {
      text: request.text,
      terms: request.terms,
      day: targetDay(visibility),
      includeProposals: visibility.includeProposals,
    }),
  }));
  const aDuration = performance.now() - started;

  // b's own time starts here: the embedding that overlapped stage a is not b's time
  const bRunStarted = monotonic();
  const wantPassages = passagesWanted(request, stageQuery(request, caller.channel).proactive);
  const bStates = await Promise.all(
    lexical.map(async ({ scope, db, stage }, i): Promise<{ outcome: StageOutcome; passages: PassageOutcome | null; state: StageState }> => {
      const off = bAvailability[i] ?? null;
      if (off !== null || bRequest === null) {
        const state = off ?? { ...STAGE_OFF };
        return { outcome: { state: "failed", reason: state.reason ?? "" }, passages: null, state };
      }
      const candidates: Candidate[] = stage.hits.map((h) => ({ scope, ruleId: h.row.rule_id, seq: h.row.seq, version: h.row.version, score: h.score }));
      const [outcome, passages] = await Promise.all([guarded(deps.log, "b", scope, bRequest, { scope, db, candidates }), wantPassages ? guardedPassages(deps.log, scope, bRequest, db) : Promise.resolve(null)]);
      return { outcome, passages, state: withPassages(stageState(outcome, monotonic() - bRunStarted), passages) };
    }),
  );
  controller.abort();

  const bundling = performance.now();
  const windows = queryWindows(request.text, targetDay(visibility));
  const results = lexical.map(({ scope, db, stage }, i) => {
    const view: GraphView = {
      scope,
      zone: settings.zone,
      day: targetDay(visibility),
      minConfidence: settings.proposedMinConfidence,
    };
    const outcome = bStates[i]?.outcome ?? { state: "failed", reason: "" };
    const passages = wantPassages ? passagePool(db, settings.lexical, { text: request.text, terms: request.terms, day: targetDay(visibility) }, bStates[i]?.passages ?? null) : EMPTY_POOL;
    return { scope, db, stage, result: scopeCandidates(db, pool(stage, outcome, (row) => dateWeight(row.said_at, settings.zone, windows)), request, visibleIn(db), view), passages };
  });
  const resolving = performance.now() - bundling;

  const cStates = await runStageC(deps, monotonic, request, caller, results);

  const finishing = performance.now();
  const perScope: ScopedHit[][] = results.map(({ scope, db, result, passages }, i) => {
    const c = cStates[i]?.outcome;
    const reranked = c?.state === "ran" ? c.candidates : null;
    const keepWeak = request.purpose === "message" && c?.state === "ran" && c.reason === null && c.candidates.length === 0;
    const rules = scopeHeads(result.candidates, reranked, settings.minCoverage, keepWeak, admitted(deps.stages.c));
    const pieces = passageHeads(passages, c?.state === "ran" ? (c.passages ?? []) : undefined, cStates[i]?.withheld ?? new Set(), settings.minCoverage);
    const heads = mergeHeads(rules, pieces, reranked !== null);
    // §17.3: a scope with `search_order: "pool"` shows the same heads in a+b order
    const ordered = reranked !== null && deps.stages.c?.orderOf?.(scope) === "pool" ? inPoolOrder(heads, result.candidates, passages) : heads;
    return ordered
      .slice(0, request.limit)
      .map((h): ScopedHit => ("hit" in h ? { scope, db, hit: h.hit } : { scope, db, passage: h.passage, others: passages.others.get(h.passage.hit.sourceId) ?? [] }));
  });
  const scores = results.flatMap(({ result, passages }) => [result.best, passages.best].filter((best) => best !== null));
  const bestCandidate = scores.length === 0 ? null : Math.max(...scores);
  const rulesByScope = new Map<string, readonly VersionRow[]>();
  // A redaction may have committed while stage b or c was waiting: a head read before it never leaves.
  // A new version of a page may also have replaced a passage head meanwhile: it leaves before `limit` counts.
  const stands = (h: ScopedHit): boolean =>
    "hit" in h ? tombstoneOf(h.db, ruleRef(h.hit.row.rule_id)) === undefined : tombstoneOf(h.db, sourceRef(h.passage.hit.sourceId)) === undefined && passageStands(h.db, h.passage.hit);
  const picked = interleave(
    perScope.map((hits) => hits.filter(stands)),
    request.limit,
  );
  const proactive = stageQuery(request, caller.channel).proactive;
  const output = deps.output ?? NO_OUTPUT;
  // §17.10: the verdict judges the scored rule heads the agent is to receive, in delivered order, while the passage
  // heads are checked; it counts only if every judged head is delivered in the end. Proposals and passages carry no
  // score, so they stay out, as before.
  const kept = results.flatMap(({ scope, db }, i) => {
    const c = cStates[i]?.outcome;
    if (c?.state !== "ran") return [];
    const scored = new Map(c.candidates.map((k) => [k.seq, k]));
    const candidates = picked
      .flatMap((h) => (h.scope === scope && "hit" in h && h.hit.rankReranker !== null ? [scored.get(h.hit.row.seq)] : []))
      .filter((k): k is Candidate => k !== undefined)
      .slice(0, COVERAGE_CANDIDATES);
    return candidates.length === 0 ? [] : [{ scope, db, candidates }];
  });
  const waited = performance.now();
  const [verdicts, checked] = await Promise.all([coverageVerdict(deps, monotonic, request, caller, kept), runCheck(output, monotonic, scopes, picked, caller, proactive)]);
  const waiting = performance.now() - waited;
  // A redaction may also have committed while the check waited.
  const chosen = picked.filter(stands);
  const headRules = new Set(chosen.flatMap((h) => ("hit" in h ? [h.hit.row.rule_id] : [])));
  // Relevance alone orders the bundles; trust only marks them (architecture.md §17.2 "Order", E-051).
  const bundleOf = (h: ScopedHit): Bundle | null => {
    const { scope, db } = h;
    if (!("hit" in h)) {
      const check = checked.states.get(passageKey(scope, h.passage.hit.sourceId)) ?? { state: "unchecked", reason: "off" };
      return buildPassageBundle(db, h.passage, { scope, zone: settings.zone, now, visibility: groupVisibility, others: h.others, headRules, check });
    }
    return buildBundle(db, h.hit, {
      scope,
      zone: settings.zone,
      now,
      recheckAfterDays: settings.recheckAfterDays,
      visibility: groupVisibility,
      conflictView: request.include_proposals === true ? "all" : "default",
      proposedMinConfidence: settings.proposedMinConfidence,
      visibleRules: () => {
        const cached = rulesByScope.get(scope);
        if (cached !== undefined) return cached;
        const rules = currentVersionsNotRejected(db);
        rulesByScope.set(scope, rules);
        return rules;
      },
    });
  };
  const bundles: Bundle[] = chosen.flatMap((h) => bundleOf(h) ?? []);
  const stageA: StageState = {
    state: "ran",
    duration_ms: Math.round(aDuration + resolving + performance.now() - finishing - waiting),
    reason: null,
  };

  const bByScope = opened.map(({ scope }, i) => ({ scope, state: bStates[i]?.state ?? { ...STAGE_OFF } }));
  const cByScope = opened.map(({ scope }, i) => ({ scope, state: cStates[i]?.state ?? { ...STAGE_OFF } }));
  const stages = { a: stageA, b: aggregateStage(bByScope), c: aggregateStage(cByScope), check: aggregateStage(checked.byScope) };
  const query = mergeQueries(results.map((r) => r.stage));
  const inputHash = request.text === undefined ? null : sha256(request.text);
  // only what the caller named, or a proactive search, which always serves a message: a default never
  // reaches the log, so an agent that skipped the mail prompt cannot bring mail words in as a lookup
  const purpose = caller.channel === "proactive" ? "message" : request.purpose;
  opened.forEach(({ scope, db }, i) => {
    const refs = bundles
      .filter((b) => b.head.scope === scope)
      .map((b) => b.head.ref);
    // `purpose` keeps terms of a foreign message apart: the gap report shows only those of a lookup
    const own = { a: stageA, b: bByScope[i]?.state ?? { ...STAGE_OFF }, c: cByScope[i]?.state ?? { ...STAGE_OFF }, check: checked.byScope[i]?.state ?? { ...NO_CHECK }, ...(purpose === undefined ? {} : { purpose }) };
    db.prepare(
      `INSERT INTO search_log (id, at, grant_id, channel, operation, outcome, cross_scope, refs,
         terms, variants, stages, input_sha256)
       VALUES (?, ?, ?, ?, 'search', 200, ?, ?, ?, ?, ?, ?)`,
    ).run(
      searchId,
      now.toISOString(),
      caller.grantId,
      caller.channel,
      request.cross_scope ? 1 : 0,
      JSON.stringify(refs),
      JSON.stringify(query.terms),
      JSON.stringify(query.variants),
      JSON.stringify(own),
      inputHash,
    );
  });

  const belowThreshold = cStates.some((c) => c.outcome?.state === "ran" && c.outcome.reason === null);
  const abstained = abstention(bundles.length, bestCandidate, settings.minCoverage, belowThreshold);
  const live = await Promise.all(scopes.map((scope) => output.live(scope, bundles.flatMap((b) => (b.head.scope !== scope || isPassageHead(b.head) ? [] : b.head.entities.map((e) => e.ref))))));
  const answer: SearchResponse = { coverage: "partial", not_connected: output.notConnected(scopes), live: live.flat(), search_id: searchId, scopes, stages, query, bundles, abstained };
  // §17.10: coverage is assessed on what the agent receives. The caller measures the answer with the longest coverage
  // word, so the final one never delivers fewer bundles than counted here.
  const delivered = bundles.slice(0, Math.max(0, Math.min(bundles.length, deps.delivered?.(answer) ?? bundles.length)));
  const deliveredRules = new Set(delivered.flatMap((b) => (isPassageHead(b.head) ? [] : [`${b.head.scope}\u0000${b.head.ref.split("@")[0] ?? ""}`])));
  const verdict = bestVerdict(
    kept.flatMap(({ scope, candidates }, i): { verdict: number; voided: boolean }[] => {
      const given = verdicts[i] ?? null;
      if (given === null) return [];
      if (candidates.every((k) => deliveredRules.has(`${scope}\u0000${ruleRef(k.ruleId)}`))) return [{ verdict: given, voided: false }];
      // a judged head was erased meanwhile or cut from the delivery: the verdict judged more than the agent gets
      deps.log.info("coverage-verdict-capped", { scope, judged: candidates.length });
      return [{ verdict: given, voided: true }];
    }),
  );
  // §17.11: a first bundle alone over the cap delivers only the note that something is on record (knowledge/read.ts)
  const coverage =
    delivered.length === 0 && bundles.length > 0
      ? "partial"
      : coverageOf({ scores: delivered.map((b) => b.head.rank.reranker), reranked: cStates.some((c) => c.outcome?.state === "ran"), proactive, verdict: verdict?.verdict ?? null, verdictVoided: verdict?.voided ?? false }, output.thresholds);
  return { ...answer, coverage };
}
