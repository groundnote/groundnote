import type { Db } from "../db/connection.js";
import { passageIndex } from "../db/passages.js";
import { sourceRef } from "../domain/ids.js";
import { tombstoneOf } from "../domain/redacted.js";
import { rrf } from "./fusion.js";
import type { LexicalCandidate } from "./lexical/index.js";
import type { LexicalOptions } from "./lexical/options.js";
import type { SearchRequest } from "./schemas.js";
import type { PassageCandidate, PassageOutcome } from "./stage.js";

/** Passage heads of a scope that go to stage c with its rules (D405); one per page, best first. */
export const RERANK_PASSAGES = 20;

/** A passage found by stage a or b, before bundling (D404). */
export interface PassageHit {
  sourceId: string;
  version: number;
  passageNo: number;
  seq: number;
  /** Stage a fusion value; null for a passage only stage b found. */
  score: number | null;
  rankB: number | null;
  rankRrf: number | null;
  coverage: number | null;
  matchedTerms: number | null;
  foundVia: string[];
}

/** The passages of one scope: one head per page in pool order, the other hits of each page, the best coverage. */
export interface PassagePool {
  heads: PassageHit[];
  others: ReadonlyMap<string, readonly PassageHit[]>;
  best: number | null;
}

export const EMPTY_POOL: PassagePool = Object.freeze({ heads: [], others: new Map(), best: null });

/**
 * Whether a search shows passages (D404). Not where the request narrows to what only an entry has: a
 * relation, an entity, kinds without `passage`, or a day in the past (a passage is the page as it is
 * now). Not for a search that serves a message: those stay with entries, which a person decided.
 */
export function passagesWanted(request: SearchRequest, proactive: boolean): boolean {
  if (proactive || request.relation !== undefined || request.entity !== undefined || request.as_of !== null) return false;
  return request.kinds === undefined || request.kinds.includes("passage");
}

interface PassageKey {
  source_id: string;
  version: number;
  passage_no: number;
}

/**
 * Stage a over the passage index of one scope, and the passages stage b found: every stage-a hit stays,
 * b-only hits are checked against the query by stage a (`found_via` + `semantic`); RRF over both lists
 * when b ran, else the stage-a order. A passage of a redacted page never enters.
 */
export function passagePool(db: Db, options: LexicalOptions, query: { text: string | undefined; terms: readonly string[] | undefined; day: string }, b: PassageOutcome | null): PassagePool {
  const index = passageIndex(db, options);
  const lexical = { today: query.day, includeProposals: false, ...(query.text === undefined ? {} : { text: query.text }), ...(query.terms === undefined ? {} : { terms: query.terms }) };
  const result = index.search(lexical);
  const read = db.prepare("SELECT source_id, version, passage_no FROM passage WHERE seq = ?");
  // a new version of a page between stage b and here reuses passage seqs: a b hit counts only on the passage it named
  const ran =
    b?.state === "ran"
      ? b.passages.filter((p) => {
          const key = read.get(p.seq) as PassageKey | undefined;
          return key?.source_id === p.sourceId && key.version === p.version && key.passage_no === p.passageNo;
        })
      : null;
  const aSeqs = result.candidates.map((c) => c.seq);
  const inA = new Set(aSeqs);
  const extra = ran === null ? [] : result.explain(ran.map((p) => p.seq).filter((seq) => !inA.has(seq)));
  const cosine = new Map((ran ?? []).map((p) => [p.seq, p.score]));
  const fused = ran === null ? null : rrf([aSeqs, ran.map((p) => p.seq)]);
  const entries = [
    ...result.candidates.map((c) => ({ c, lexical: true })),
    ...extra.map((c) => ({ c: { ...c, foundVia: [...c.foundVia, "semantic"] }, lexical: false })),
  ];
  const position = new Map(entries.map((e, i) => [e.c.seq, i]));
  if (fused !== null) entries.sort((x, y) => (fused.get(y.c.seq) ?? 0) - (fused.get(x.c.seq) ?? 0) || (position.get(x.c.seq) ?? 0) - (position.get(y.c.seq) ?? 0));
  const redacted = new Map<string, boolean>();
  const standing = (sourceId: string): boolean => {
    const known = redacted.get(sourceId);
    if (known !== undefined) return !known;
    const gone = tombstoneOf(db, sourceRef(sourceId)) !== undefined;
    redacted.set(sourceId, gone);
    return !gone;
  };
  const hits = entries.flatMap(({ c, lexical: inLexical }: { c: LexicalCandidate; lexical: boolean }): PassageHit[] => {
    const key = read.get(c.seq) as PassageKey | undefined;
    if (key === undefined || !standing(key.source_id)) return [];
    return [
      {
        sourceId: key.source_id,
        version: key.version,
        passageNo: key.passage_no,
        seq: c.seq,
        score: inLexical ? c.score : null,
        rankB: cosine.get(c.seq) ?? null,
        rankRrf: fused === null ? null : (fused.get(c.seq) ?? 0),
        coverage: c.coverage,
        matchedTerms: c.matchedTerms,
        foundVia: c.foundVia,
      },
    ];
  });
  const heads: PassageHit[] = [];
  const others = new Map<string, PassageHit[]>();
  for (const hit of hits) {
    const page = others.get(hit.sourceId);
    if (page === undefined) {
      heads.push(hit);
      others.set(hit.sourceId, []);
    } else page.push(hit);
  }
  const best = hits.length === 0 ? null : Math.max(...hits.map((h) => h.coverage ?? 0));
  return { heads, others, best };
}

export function passageCandidate(scope: string, hit: PassageHit): PassageCandidate {
  return { scope, sourceId: hit.sourceId, version: hit.version, passageNo: hit.passageNo, seq: hit.seq, score: hit.rankRrf ?? hit.score ?? 0 };
}
