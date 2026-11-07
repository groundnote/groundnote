import type { SupportWindow } from "../../contracts/ports.js";
import type { Db } from "../../db/connection.js";
import { findSecrets } from "../../decision/policy/secrets.js";
import { normalizeQuote, quoteSpan } from "../quote-check.js";
import { latestSourceVersion, readSourceVersion } from "../source-read.js";

/** Segments shown on each side of the quoted span: enough to judge, no more of the source. */
export const SUPPORT_CONTEXT_SEGMENTS = 1;

export interface WindowQuery {
  sourceId: string;
  quote: string;
  /** False for an agent without `read`: retract would tell it what a verdict on hidden text said. */
  canRead: boolean;
}

/**
 * What `ProposalPort.settle` shows the judge (docs/memory.md, "Quote support"), built only from the
 * stored source and never from the caller: the segments around the quote, nothing for a quote that
 * stands in an attachment, the quote alone without segments, for a blind agent or when the window
 * holds a secret.
 */
export function supportWindow(db: Db, query: WindowQuery): SupportWindow {
  const alone: SupportWindow = { from: "quote", window: query.quote };
  if (!query.canRead || query.sourceId.startsWith("manual:")) return alone;
  const version = latestSourceVersion(db, query.sourceId);
  const source = version === undefined ? undefined : readSourceVersion(db, query.sourceId, version);
  if (source === undefined) return alone;
  const span = source.segments.length === 0 ? null : quoteSpan(source.segments, query.quote);
  if (span === null) {
    const wanted = normalizeQuote(query.quote);
    const inAttachment = source.attachments.some((a) => a.text !== null && normalizeQuote(a.text).includes(wanted));
    return inAttachment ? { from: "attachment" } : alone;
  }
  const ordered = [...source.segments].sort((a, b) => a.n - b.n);
  const first = ordered.findIndex((s) => s.n === span.first);
  const last = ordered.findIndex((s) => s.n === span.last);
  const window = ordered
    .slice(Math.max(0, first - SUPPORT_CONTEXT_SEGMENTS), last + SUPPORT_CONTEXT_SEGMENTS + 1)
    .map((s) => s.text)
    .join(" ");
  return segmentsOrQuote(window, query.quote);
}

/** Nothing leaves the server before the secret scan: a window with a secret falls back to the quote. */
export function segmentsOrQuote(window: string, quote: string): SupportWindow {
  return findSecrets([window]).length > 0 ? { from: "quote", window: quote } : { from: "segments", window };
}
