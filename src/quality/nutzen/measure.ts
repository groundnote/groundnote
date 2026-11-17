import type { QuoteCheck } from "../../domain/quote-check.js";
import type { Fraction } from "../suites.js";
import type { UseCase } from "./cases.js";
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
}

export interface UseSearchAnswer {
  /** In answer order. */
  heads: readonly UseHead[];
  /** `stages.b.state` of the answer. */
  stageB: string;
}

export interface UseSearchPort {
  /** `proposals`: whether proposed entries count (`include_proposals`); the four metrics take them, `default_top5` does not. */
  search(scope: string, text: string, purpose: UsePurpose, now: Date, proposals: boolean): Promise<UseSearchAnswer>;
}

export interface UseQuotePort {
  check(head: UseHead): QuoteCheck;
}

export interface UsePorts {
  search: UseSearchPort;
  quotes: UseQuotePort;
  /** Current versions without a vector of the model, as the opener left them. */
  vectorsMissing(): number;
}

export const METRICS = ["top1", "top5", "quote_fidelity", "false_hits"] as const;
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
  reported: {
    recall_at_5: Fraction;
    /** top5 with an agent's default request (`include_proposals: false`): what an agent sees before anything is approved. */
    default_top5: Fraction;
    wrong_top1_message: Fraction;
    fidelity_source_unknown: number;
    stage_b_ran: number;
    vectors_missing: number;
  };
  /** Positive cases with a top-5 hit, sorted: the baseline compares them case by case. */
  top5_hits: string[];
  /** Top-5 entry refs per case: two passes must agree on them. */
  ranked: Record<string, string[]>;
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
    metrics: { top1: fraction(), top5: fraction(), quote_fidelity: fraction(), false_hits: fraction() },
    by_art: { question: { top1: fraction(), top5: fraction() }, mail: { top1: fraction(), top5: fraction() } },
    reported: { recall_at_5: fraction(), default_top5: fraction(), wrong_top1_message: fraction(), fidelity_source_unknown: 0, stage_b_ran: 0, vectors_missing: 0 },
    top5_hits: [],
    ranked: {},
  };
}

function countPositive(out: UseNumbers, item: UseCase, top: readonly UseHead[]): void {
  const first = top[0];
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
      countPositive(out, item, top);
      const plain = await ports.search.search(scope, item.text, purposeOf(item), now, false);
      if (requireB && plain.stageB !== "ran") return { ok: false, error: "stage-b-missing" };
      if (plain.stageB === "ran") out.reported.stage_b_ran += 1;
      count(out.reported.default_top5, topOf(plain).some((head) => hitsAny(head.source, item.expected)));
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
  out.reported.vectors_missing = ports.vectorsMissing();
  return { ok: true, numbers: out };
}

/** Whether two passes ranked the same refs for every case. */
export function sameRanking(a: UseNumbers, b: UseNumbers): boolean {
  const ids = Object.keys(a.ranked);
  if (ids.length !== Object.keys(b.ranked).length) return false;
  return ids.every((id) => JSON.stringify(a.ranked[id]) === JSON.stringify(b.ranked[id]));
}
