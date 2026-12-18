import type { QuoteCheck } from "../../domain/quote-check.js";
import type { TrustLevel } from "../../trust/schemas.js";
import type { Fraction } from "../suites.js";
import type { ExpectedStatement, UseCase } from "./cases.js";
import { hits, hitsAny } from "./match.js";

/**
 * The measuring core of the use watch (eval/nutzen/SCHNITT.md §2): one search per case, the top 5 entry heads, four
 * numbers and the reported ones beside them. It reads texts and quotes but answers numbers and case ids only.
 */

export const TOP = 5;

export type UsePurpose = "lookup" | "message";

/** A head of the answer as the measure reads it; `passage` heads are page text and never ranked. */
export interface UseHead {
  ref: string;
  passage: boolean;
  source: { kind: string; id: string; quote: string; redacted: boolean };
  /** `trust.level` of an entry head (architecture.md §17.2); null for a passage. */
  trust: TrustLevel | null;
}

export interface UseSearchAnswer {
  /** In answer order. */
  heads: readonly UseHead[];
  /** `stages.b.state` of the answer. */
  stageB: string;
  /** `ran`, or `stages.c.state: reason` of the answer (as eval/semantic tallies it); codes and counts, never content. */
  stageC: string;
}

export interface UseSearchPort {
  /**
   * `proposals`: true asks with `include_proposals: true` (the four case metrics); false asks an agent's default request,
   * without the key, so the default view of architecture.md §17.2 answers (`default_*`, §17.8).
   */
  search(scope: string, text: string, purpose: UsePurpose, now: Date, proposals: boolean): Promise<UseSearchAnswer>;
}

export interface UseQuotePort {
  check(head: UseHead): QuoteCheck;
}

export interface UseRecordPort {
  /** Whether a current version of the scope that is neither rejected nor redacted hits the statement (§2.1). */
  holds(expected: ExpectedStatement): boolean;
}

export interface UsePorts {
  search: UseSearchPort;
  quotes: UseQuotePort;
  record: UseRecordPort;
  /** Current versions without a vector of the model, as the opener left them. */
  vectorsMissing(): number;
}

/** The metrics with an alarm; `default_top1` and `default_top5` are the agent's default request (§17.8, V5). */
export const METRICS = ["top1", "top5", "quote_fidelity", "false_hits", "default_top1", "default_top5"] as const;
export type UseMetric = (typeof METRICS)[number];

export interface UseCounts {
  question: number;
  mail: number;
  negative: number;
}

export interface UseNumbers {
  /** `question` and `mail` count positive cases; `negative` every case with nothing expected. */
  cases: UseCounts;
  metrics: Record<UseMetric, Fraction>;
  by_art: { question: { top1: Fraction; top5: Fraction }; mail: { top1: Fraction; top5: Fraction } };
  /**
   * Positive cases where the scope holds at least one expected statement: the ceiling of `top1` and `top5`. A case
   * below it is missing from the memory, not missed by the search. Beside `reported`, since the history keeps no copy:
   * it alarms nothing and the frozen copy answers it again.
   */
  reachable: Fraction;
  reported: {
    recall_at_5: Fraction;
    /** Top-5 heads of the default request with level `confirmed`, over all of them. */
    default_confirmed_share: Fraction;
    /** Unconfirmed or disputed rank-1 heads of the default request that hit no expected statement, over all of them. */
    unconfirmed_off_target: Fraction;
    wrong_top1_message: Fraction;
    fidelity_source_unknown: number;
    stage_b_ran: number;
    vectors_missing: number;
  };
  /** Positive cases with a top-5 hit, sorted: the baseline compares them case by case. */
  top5_hits: string[];
  /** Top-5 entry refs per case: two passes must agree on them. */
  ranked: Record<string, string[]>;
  /** Top-5 entry refs of the default request per positive case: `default_*` alarm too, so two passes must agree here as well. */
  ranked_default: Record<string, string[]>;
  /** Refs of the unconfirmed or disputed top-5 heads of the default request, sorted and once: the next run reads their verdicts. */
  unconfirmed_refs: string[];
}

export type UseMeasure = { ok: true; numbers: UseNumbers } | { ok: false; error: "stage-b-missing" | "time-budget" };

const QUOTED_SOURCES = new Set(["jamie", "mail", "chat"]);

const fraction = (): Fraction => ({ numerator: 0, denominator: 0 });

function count(target: Fraction, hit: boolean): void {
  target.denominator += 1;
  if (hit) target.numerator += 1;
}

/** §2.3: negatives always as a message (in `lookup` stage a nearly always finds something); `mail` as a message. */
export function purposeOf(item: UseCase): UsePurpose {
  return item.expected.length === 0 || item.art === "mail" ? "message" : "lookup";
}

function emptyNumbers(): UseNumbers {
  return {
    cases: { question: 0, mail: 0, negative: 0 },
    metrics: { top1: fraction(), top5: fraction(), quote_fidelity: fraction(), false_hits: fraction(), default_top1: fraction(), default_top5: fraction() },
    by_art: { question: { top1: fraction(), top5: fraction() }, mail: { top1: fraction(), top5: fraction() } },
    reachable: fraction(),
    reported: {
      recall_at_5: fraction(),
      default_confirmed_share: fraction(),
      unconfirmed_off_target: fraction(),
      wrong_top1_message: fraction(),
      fidelity_source_unknown: 0,
      stage_b_ran: 0,
      vectors_missing: 0,
    },
    top5_hits: [],
    ranked: {},
    ranked_default: {},
    unconfirmed_refs: [],
  };
}

const UNCONFIRMED: ReadonlySet<TrustLevel | null> = new Set<TrustLevel | null>(["unconfirmed", "conflict"]);

/** The default request of a positive case (§17.8): what an agent sees without `include_proposals`, and how much of it is confirmed. */
function countDefault(out: UseNumbers, item: UseCase, top: readonly UseHead[], unconfirmed: Set<string>): void {
  const first = top[0];
  count(out.metrics.default_top1, first !== undefined && hitsAny(first.source, item.expected));
  count(out.metrics.default_top5, top.some((head) => hitsAny(head.source, item.expected)));
  for (const head of top) {
    count(out.reported.default_confirmed_share, head.trust === "confirmed");
    if (UNCONFIRMED.has(head.trust)) unconfirmed.add(head.ref);
  }
  if (first !== undefined && UNCONFIRMED.has(first.trust)) count(out.reported.unconfirmed_off_target, !hitsAny(first.source, item.expected));
}

function countPositive(out: UseNumbers, item: UseCase, top: readonly UseHead[], record: UseRecordPort): void {
  const first = top[0];
  count(out.reachable, item.expected.some((expected) => record.holds(expected)));
  const top1 = first !== undefined && hitsAny(first.source, item.expected);
  const top5 = top.some((head) => hitsAny(head.source, item.expected));
  out.cases[item.art] += 1;
  count(out.metrics.top1, top1);
  count(out.metrics.top5, top5);
  count(out.by_art[item.art].top1, top1);
  count(out.by_art[item.art].top5, top5);
  if (top5) out.top5_hits.push(item.id);
  for (const expected of item.expected) count(out.reported.recall_at_5, top.some((head) => hits(head.source, expected)));
  if (item.art === "mail") count(out.reported.wrong_top1_message, first !== undefined && !top1);
}

const topOf = (answer: UseSearchAnswer): UseHead[] => answer.heads.filter((head) => !head.passage).slice(0, TOP);

/**
 * Runs every case once, with proposals counted (SCHNITT §7.7: the watch measures whether the search finds a statement;
 * how much is approved is a number of its own), and every positive case once more with an agent's default request. `fallbackAt` is the moment a case without `at` is asked: the copy's `frozen_at` in stage 1,
 * so entries do not expire week by week. `requireB`: a run that was asked to measure stages a and b ends when a search
 * ran without b, so it never reports stage-a numbers as a+b; otherwise `stage_b_ran` only counts the searches where b ran.
 * `stop`, asked before every case, ends the measure with `time-budget`: stage 2 holds a shared lock while it runs.
 */
export async function measureUse(scope: string, cases: readonly UseCase[], ports: UsePorts, fallbackAt: Date, requireB: boolean, stop: () => boolean = () => false): Promise<UseMeasure> {
  const out = emptyNumbers();
  const checked = new Map<string, QuoteCheck>();
  const unconfirmed = new Set<string>();
  for (const item of cases) {
    if (stop()) return { ok: false, error: "time-budget" };
    const now = item.at === undefined ? fallbackAt : new Date(item.at);
    const answer = await ports.search.search(scope, item.text, purposeOf(item), now, true);
    if (requireB && answer.stageB !== "ran") return { ok: false, error: "stage-b-missing" };
    if (answer.stageB === "ran") out.reported.stage_b_ran += 1;
    const top = topOf(answer);
    out.ranked[item.id] = top.map((head) => head.ref);
    if (item.expected.length === 0) {
      out.cases.negative += 1;
      count(out.metrics.false_hits, top.length > 0);
    } else {
      countPositive(out, item, top, ports.record);
      const plain = await ports.search.search(scope, item.text, purposeOf(item), now, false);
      if (requireB && plain.stageB !== "ran") return { ok: false, error: "stage-b-missing" };
      if (plain.stageB === "ran") out.reported.stage_b_ran += 1;
      const plainTop = topOf(plain);
      out.ranked_default[item.id] = plainTop.map((head) => head.ref);
      countDefault(out, item, plainTop, unconfirmed);
    }
    for (const head of top) {
      if (!QUOTED_SOURCES.has(head.source.kind) || head.source.redacted) continue;
      const check = checked.get(head.ref) ?? ports.quotes.check(head);
      checked.set(head.ref, check);
      count(out.metrics.quote_fidelity, check === "found");
      if (check === "source-unknown") out.reported.fidelity_source_unknown += 1;
    }
  }
  out.top5_hits.sort();
  out.unconfirmed_refs = [...unconfirmed].sort();
  out.reported.vectors_missing = ports.vectorsMissing();
  return { ok: true, numbers: out };
}

/** The case ids whose ranked refs differ between `a` and `b`, a case present in only one of them included. */
function differingRefs(a: Record<string, string[]>, b: Record<string, string[]>): Set<string> {
  const ids = new Set([...Object.keys(a), ...Object.keys(b)]);
  return new Set([...ids].filter((id) => JSON.stringify(a[id]) !== JSON.stringify(b[id])));
}

/**
 * How many cases two passes ranked differently, with proposals or with the default request. With stage c a network model
 * scores, so a pass may differ from the other one; the runner reports this count instead of ending `unstable` (V-29).
 */
export function rankingDiffs(a: UseNumbers, b: UseNumbers): number {
  return new Set([...differingRefs(a.ranked, b.ranked), ...differingRefs(a.ranked_default, b.ranked_default)]).size;
}

/** Whether two passes ranked the same refs for every case, with proposals and with the default request. */
export function sameRanking(a: UseNumbers, b: UseNumbers): boolean {
  return rankingDiffs(a, b) === 0;
}
