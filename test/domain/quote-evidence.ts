import { charCount } from "../../src/search/terms.js";
import {
  allSegments,
  diagnose,
  jamieWindows,
  MIN_QUOTE_CHARS,
  quoteInWindow,
  readings,
  segmentUnits,
  wordsOf,
  type QuoteDiagnosis,
  type Unit,
  type WindowSegment,
} from "../../src/domain/quote-check.js";

/**
 * The checks over the raw text, the oracle of the stored forms: what a mail or a chat day would answer
 * if the server normalized it again for every quote, which it must not do.
 */
export type QuoteEvidence =
  | { kind: "mail"; excerpt: string }
  | { kind: "jamie"; segments: readonly WindowSegment[]; timestampS: number }
  | { kind: "chat"; segments: readonly WindowSegment[] };

export function quoteFound(quote: string, evidence: QuoteEvidence): boolean {
  if (evidence.kind === "jamie") return quoteInWindow(quote, jamieWindows(evidence.segments)(evidence.timestampS));
  const wanted = readings(quote).filter((w) => charCount(w) >= MIN_QUOTE_CHARS);
  const text = evidence.kind === "mail" ? evidence.excerpt : allSegments(evidence.segments);
  return readings(text).some((r) => wanted.some((w) => r.includes(w)));
}

function unitsOf(evidence: QuoteEvidence): Unit[] {
  if (evidence.kind !== "mail") return segmentUnits(evidence.segments);
  return evidence.excerpt.split(/\r?\n/u).map((line, i) => ({ at: i + 1, words: wordsOf(line), place: () => ({ line: i + 1 }) }));
}

export function diagnoseQuote(quote: string, evidence: QuoteEvidence, canLocate: boolean): QuoteDiagnosis {
  return diagnose(quote, evidence.kind, canLocate, () => unitsOf(evidence));
}

/** The jamie window: its segments, in `n` order, joined by a space. */
export function jamieWindow(segments: readonly WindowSegment[], timestampS: number): string {
  return (jamieWindows(segments)(timestampS)?.core ?? []).map((s) => s.text).join(" ");
}
