import type { SupportWindow } from "../../contracts/ports.js";
import type { Db } from "../../db/connection.js";
import { findSecrets } from "../../decision/policy/secrets.js";
import { normalizeQuote, quoteSpan } from "../quote-check.js";
import { latestSourceVersion, readSourceVersion, type SourceVersion, type VersionSegment } from "../source-read.js";

/** Segments, or paragraphs of a source without segments, shown on each side of the quote. */
export const SUPPORT_CONTEXT_SEGMENTS = 2;
/** Characters of the whole window; context gives way from the outside in, the header and the quote stay. */
export const SUPPORT_WINDOW_CHARS = 4000;
/** Marks the lines of the quote; context lines are indented by as much, so the judge tells them apart. */
export const QUOTE_MARK = ">> ";
const CONTEXT_MARK = "   ";
/** Characters of the quote's start that find its paragraph in a source without segments. */
const PARAGRAPH_KEY_CHARS = 60;

export interface WindowQuery {
  sourceId: string;
  quote: string;
  /** False for an agent without `read`: retract would tell it what a verdict on hidden text said. */
  canRead: boolean;
}

/**
 * What `ProposalPort.settle` shows the judge (docs/memory.md, "Quote support"), built only from the
 * stored source and never from the caller: a header with sender, title and date, then the quote marked
 * inside its context, with the speaker of each segment, or the paragraphs around it in a source without
 * segments. Nothing for a quote that stands in an attachment; the quote alone for a blind agent or when
 * the window holds a secret.
 */
export function supportWindow(db: Db, query: WindowQuery): SupportWindow {
  const alone: SupportWindow = { from: "quote", window: query.quote };
  if (!query.canRead || query.sourceId.startsWith("manual:")) return alone;
  const version = latestSourceVersion(db, query.sourceId);
  const source = version === undefined ? undefined : readSourceVersion(db, query.sourceId, version);
  if (source === undefined) return alone;
  const span = source.segments.length === 0 ? null : quoteSpan(source.segments, query.quote);
  if (span !== null) return scanned("segments", headerOf(source), segmentLines(source.segments, span), query.quote);
  const paragraphs = paragraphLines(source.excerpt, query.quote);
  if (paragraphs !== null) return scanned("excerpt", headerOf(source), paragraphs, query.quote);
  const wanted = normalizeQuote(query.quote);
  if (source.attachments.some((a) => a.text !== null && normalizeQuote(a.text).includes(wanted))) return { from: "attachment" };
  return scanned("quote", headerOf(source), [{ quote: true, text: query.quote }], query.quote);
}

interface Line {
  quote: boolean;
  text: string;
}

function headerOf(source: SourceVersion): string {
  return `From: ${source.sender ?? "unknown"} | Title: ${source.title ?? ""} | Date: ${source.occurred_at ?? ""}`;
}

function segmentLines(segments: readonly VersionSegment[], span: { first: number; last: number }): Line[] {
  const ordered = [...segments].sort((a, b) => a.n - b.n);
  const first = ordered.findIndex((s) => s.n === span.first);
  const last = ordered.findIndex((s) => s.n === span.last);
  return ordered
    .slice(Math.max(0, first - SUPPORT_CONTEXT_SEGMENTS), last + SUPPORT_CONTEXT_SEGMENTS + 1)
    .map((s) => ({ quote: s.n >= span.first && s.n <= span.last, text: `${s.speaker ?? "unknown speaker"}: ${s.text}` }));
}

/** The paragraph that holds the quote's start and its neighbours, or null when no paragraph holds it. */
function paragraphLines(excerpt: string | null, quote: string): Line[] | null {
  if (excerpt === null) return null;
  const paragraphs = excerpt.split(/\n\s*\n/).map((p) => p.trim()).filter((p) => p !== "");
  const key = normalizeQuote(quote).slice(0, PARAGRAPH_KEY_CHARS);
  const at = key === "" ? -1 : paragraphs.findIndex((p) => normalizeQuote(p).includes(key));
  if (at < 0) return null;
  const from = Math.max(0, at - SUPPORT_CONTEXT_SEGMENTS);
  return paragraphs.slice(from, at + SUPPORT_CONTEXT_SEGMENTS + 1).map((text, i) => ({ quote: from + i === at, text }));
}

/** Drops context lines from the outside in, the side farther from the quote first, until the window fits. */
function capped(header: string, lines: Line[]): string {
  const kept = [...lines];
  const render = (): string => [header, ...kept.map((l) => `${l.quote ? QUOTE_MARK : CONTEXT_MARK}${l.text}`)].join("\n");
  let text = render();
  while (Array.from(text).length > SUPPORT_WINDOW_CHARS) {
    const firstQuote = kept.findIndex((l) => l.quote);
    const after = kept.length - 1 - kept.findLastIndex((l) => l.quote);
    if (firstQuote === 0 && after === 0) break;
    if (firstQuote >= after) kept.shift();
    else kept.pop();
    text = render();
  }
  return text;
}

function scanned(from: "segments" | "excerpt" | "quote", header: string, lines: Line[], quote: string): SupportWindow {
  return segmentsOrQuote(capped(header, lines), quote, from);
}

/** Nothing leaves the server before the secret scan: a window with a secret falls back to the quote. */
export function segmentsOrQuote(window: string, quote: string, from: "segments" | "excerpt" | "quote" = "segments"): SupportWindow {
  return findSecrets([window]).length > 0 ? { from: "quote", window: quote } : { from, window };
}
