import type { SupportWindow } from "../../contracts/ports.js";
import type { Db } from "../../db/connection.js";
import { findSecrets } from "../../decision/policy/secrets.js";
import { ownText } from "../../trust/own-text.js";
import { attachmentHolding, normalizeQuote, quoteFromAttachment, quoteSpan } from "../quote-check.js";
import { latestSourceVersion, readSourceVersion, type SourceVersion, type VersionSegment } from "../source-read.js";

/** Segments, or paragraphs of a source without segments, shown on each side of the quote. */
export const SUPPORT_CONTEXT_SEGMENTS = 2;
/**
 * Characters of the whole window. Context gives way from the outside in; when the quote's own segment or
 * paragraph still does not fit, the window is the header and the quote alone on one line, which always fits:
 * a quote has at most 2000 characters (`EntryProposalBody`), each header field at most `HEADER_FIELD_CHARS`.
 */
export const SUPPORT_WINDOW_CHARS = 4000;
const HEADER_FIELD_CHARS = 300;
/** Starts every line of the quote; every context line starts with `CONTEXT_MARK`, so no source line can pass for the quote. */
export const QUOTE_MARK = ">> ";
export const CONTEXT_MARK = "   ";
/** Every character a reader may take for a line break, so no source text starts a line the mark does not see. */
const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;

type WindowFrom = "segments" | "excerpt" | "quote";

export interface WindowQuery {
  sourceId: string;
  quote: string;
  /** False for an agent without `read`: retract would tell it what a verdict on hidden text said. */
  canRead: boolean;
  /**
   * The scope trusts `operator-self`: the judge sees only the mail's own text (`ownText`), never the quoted customer below,
   * or a statement of the customer would pass as following from the operator's context (V7b security review, S6).
   */
  ownTextOnly: boolean;
}

/**
 * What `ProposalPort.settle` shows the judge (docs/memory.md, "Quote support"), built only from the
 * stored source and never from the caller: a header with sender, title and date, then the quote marked
 * inside its context, with the speaker of each segment, or the paragraphs around it when the mail text
 * holds the whole quote. Nothing for a quote that stands in an attachment, also for a blind agent; the quote
 * alone for a blind agent or when the window holds a secret.
 */
export function supportWindow(db: Db, query: WindowQuery): SupportWindow {
  const alone: SupportWindow = { from: "quote", window: query.quote };
  if (query.sourceId.startsWith("manual:")) return alone;
  // Before the blind exit: the quote alone of an agent without `read` would hand attachment text to the judge.
  if (quoteFromAttachment(db, query.sourceId, query.quote)) return { from: "attachment" };
  if (!query.canRead) return alone;
  const version = latestSourceVersion(db, query.sourceId);
  const source = version === undefined ? undefined : readSourceVersion(db, query.sourceId, version);
  if (source === undefined) return alone;
  const header = headerOf(source, query.ownTextOnly);
  const span = source.segments.length === 0 ? null : quoteSpan(source.segments, query.quote);
  if (span !== null) return scanned("segments", header, segmentBlocks(source.segments, span), query.quote);
  const paragraphs = paragraphBlocks(query.ownTextOnly && source.excerpt !== null ? ownText(source.excerpt) : source.excerpt, query.quote);
  if (paragraphs !== null) return scanned("excerpt", header, paragraphs, query.quote);
  if (attachmentHolding(source.attachments, query.quote) !== null) return { from: "attachment" };
  return scanned("quote", header, [{ quote: true, text: query.quote }], query.quote);
}

/** One segment or paragraph; `quote` marks the ones the quote stands in. */
interface Block {
  quote: boolean;
  text: string;
}

const field = (text: string | null, empty: string): string => (text === null ? empty : Array.from(text).slice(0, HEADER_FIELD_CHARS).join(""));

/** Without the title where only the own text counts: a reply's title is the customer's subject (V7c security review, S3). */
function headerOf(source: SourceVersion, ownTextOnly: boolean): string {
  const title = ownTextOnly ? "" : ` | Title: ${field(source.title, "")}`;
  return `From: ${field(source.sender, "unknown")}${title} | Date: ${field(source.occurred_at, "")}`.split(LINE_BREAK).map((part) => part.trim()).join(" ");
}

function segmentBlocks(segments: readonly VersionSegment[], span: { first: number; last: number }): Block[] {
  const ordered = [...segments].sort((a, b) => a.n - b.n);
  const first = ordered.findIndex((s) => s.n === span.first);
  const last = ordered.findIndex((s) => s.n === span.last);
  return ordered
    .slice(Math.max(0, first - SUPPORT_CONTEXT_SEGMENTS), last + SUPPORT_CONTEXT_SEGMENTS + 1)
    .map((s) => ({ quote: s.n >= span.first && s.n <= span.last, text: `${s.speaker ?? "unknown speaker"}: ${s.text}` }));
}

/**
 * The paragraphs the quote spans and their neighbours, or null when the mail text does not hold the whole
 * quote: a quote from an attachment whose start also stands in the mail goes the attachment's way. Each
 * paragraph is normalized once and the quote found once in their join, so the work stays linear.
 */
function paragraphBlocks(excerpt: string | null, quote: string): Block[] | null {
  if (excerpt === null) return null;
  const paragraphs = excerpt
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => normalizeQuote(p) !== "");
  const normalized = paragraphs.map(normalizeQuote);
  const starts: number[] = [];
  let offset = 0;
  for (const text of normalized) {
    starts.push(offset);
    offset += text.length + 1;
  }
  const wanted = normalizeQuote(quote);
  const hit = wanted === "" ? -1 : normalized.join(" ").indexOf(wanted);
  if (hit < 0) return null;
  const paragraphAt = (position: number): number => starts.findLastIndex((s) => s <= position);
  const at = paragraphAt(hit);
  const end = paragraphAt(hit + wanted.length - 1);
  const from = Math.max(0, at - SUPPORT_CONTEXT_SEGMENTS);
  return paragraphs.slice(from, end + SUPPORT_CONTEXT_SEGMENTS + 1).map((text, i) => ({ quote: from + i >= at && from + i <= end, text }));
}

/** Every line of a block carries its mark; a `>` at the start of a source line is set apart from the mark. */
function rendered(block: Block): string {
  const mark = block.quote ? QUOTE_MARK : CONTEXT_MARK;
  return block.text
    .split(LINE_BREAK)
    .map((line) => `${mark}${line.replace(/^>/, "> >")}`)
    .join("\n");
}

const length = (text: string): number => Array.from(text).length;

/** Drops context from the outside in, the side farther from the quote first; then the header and the quote alone. */
function capped(header: string, blocks: readonly Block[], quote: string): string {
  const kept = [...blocks];
  const render = (): string => [header, ...kept.map(rendered)].join("\n");
  let text = render();
  while (length(text) > SUPPORT_WINDOW_CHARS) {
    const before = kept.findIndex((b) => b.quote);
    const after = kept.length - 1 - kept.findLastIndex((b) => b.quote);
    if (before <= 0 && after <= 0) return [header, rendered({ quote: true, text: quote.split(LINE_BREAK).join(" ") })].join("\n");
    if (before >= after) kept.shift();
    else kept.pop();
    text = render();
  }
  return text;
}

function scanned(from: WindowFrom, header: string, blocks: readonly Block[], quote: string): SupportWindow {
  return segmentsOrQuote(capped(header, blocks, quote), quote, from);
}

/** Nothing leaves the server before the secret scan: a window with a secret falls back to the quote. */
export function segmentsOrQuote(window: string, quote: string, from: WindowFrom): SupportWindow {
  return findSecrets([window]).length > 0 ? { from: "quote", window: quote } : { from, window };
}
