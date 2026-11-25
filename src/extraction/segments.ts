import { hasWording } from "../domain/quote-check.js";
import type { SourceVersion } from "../domain/source-read.js";

/**
 * The numbered segments of a source version and the windows over them (docs/memory.md §2). Both are a
 * pure function of the stored version, so the claim and the check of a result cut the same windows.
 */

/**
 * Characters of segment text per window (D447): a meeting of an hour is about one window. Every window repeats the fixed
 * prompt of about 10 000 tokens, so fewer, larger windows cost less; 60 000 characters are about 20 000 input tokens,
 * far inside the context of the model, and leave the output cap of a call (16 000) to what one window yields.
 */
export const WINDOW_MAX_CHARS = 60_000;
/** Segments a window repeats from the end of the one before, so a statement on a seam is seen whole. */
export const WINDOW_OVERLAP = 2;
/**
 * Characters a window repeats at most (D436): a segment over it is not repeated, so a chunk of a long attachment is
 * read once and not twice.
 */
export const WINDOW_OVERLAP_MAX_CHARS = 2_000;
/** The longest segment text a pack carries (`ContextPack.segments[].text`). */
export const SEGMENT_MAX_CHARS = 10_000;

/** The attachment a segment of a mail was read from (D414); its wording only, never a description. */
export interface SegmentAttachment {
  n: number;
  filename: string;
  origin: "text-layer" | "ocr";
  /** The segment's place inside the attachment, from 1: a window that starts at a later one says "continued". */
  part: number;
}

export interface NumberedSegment {
  n: number;
  speaker: string | null;
  /** Seconds from the start of the source; 0 where the source has no time line (a mail). */
  start_s: number;
  /** False for a paragraph of a mail: its time is the mail's, and no timestamp is claimed. */
  timed: boolean;
  text: string;
  /** Set on a segment of an attachment, whose speaker is null: a forwarded document is not the sender's word. */
  attachment?: SegmentAttachment | undefined;
}

export interface WindowBounds {
  index: number;
  count: number;
  first: number;
  last: number;
}

/** A sender as a pack carries it: an empty one names nobody and is null, as a missing one. */
export function labelOf(sender: string | null): string | null {
  return sender === null || sender.trim().length === 0 ? null : sender;
}

/** Splits at the last whitespace before the limit, so no word is cut; a word longer than the limit is. */
function chunks(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > SEGMENT_MAX_CHARS) {
    const cut = rest.lastIndexOf(" ", SEGMENT_MAX_CHARS);
    const at = cut > SEGMENT_MAX_CHARS / 2 ? cut : SEGMENT_MAX_CHARS;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest.length > 0) out.push(rest);
  return out;
}

/** Paragraphs of a mail text; the sender speaks all of them. */
function paragraphs(excerpt: string): string[] {
  return excerpt
    .split(/\r?\n\s*\r?\n/u)
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .flatMap(chunks);
}

/**
 * The paragraphs of a mail's text, then the paragraphs of each attachment with wording in the order of its `n`
 * (D414), numbered on. Every attachment is read whole (D436), so the numbers of what an earlier cut read stay.
 */
function mailSegments(version: SourceVersion): NumberedSegment[] {
  const segments: NumberedSegment[] = (version.excerpt === null ? [] : paragraphs(version.excerpt)).map((text, i) => ({
    n: i + 1,
    speaker: labelOf(version.sender),
    start_s: 0,
    timed: false,
    text,
  }));
  for (const attachment of [...version.attachments].sort((a, b) => a.n - b.n)) {
    if (!hasWording(attachment)) continue;
    paragraphs(attachment.text).forEach((text, i) => {
      const read: SegmentAttachment = { n: attachment.n, filename: attachment.filename, origin: attachment.text_origin, part: i + 1 };
      segments.push({ n: segments.length + 1, speaker: null, start_s: 0, timed: false, text, attachment: read });
    });
  }
  return segments;
}

/**
 * Segments of a version: the stored segments of a meeting or chat, else the paragraphs of its text, and for a
 * mail its attachments with wording after them (D414, lifts D313).
 */
export function segmentsOf(version: SourceVersion): NumberedSegment[] {
  if (version.segments.length > 0) {
    let n = 0;
    return version.segments.flatMap((segment) =>
      chunks(segment.text).map((text) => {
        n += 1;
        return { n, speaker: segment.speaker ?? null, start_s: segment.start_s, timed: true, text };
      }),
    );
  }
  if (version.kind === "mail") return mailSegments(version);
  if (version.excerpt === null) return [];
  return paragraphs(version.excerpt).map((text, i) => ({ n: i + 1, speaker: labelOf(version.sender), start_s: 0, timed: false, text }));
}

/** The part of a segment (D436): 0 for the text of the source, the attachment's `n` for an attachment. */
function partOf(segment: NumberedSegment | undefined): number {
  return segment?.attachment?.n ?? 0;
}

/** How many segments ending at `end` the next window repeats: at most `WINDOW_OVERLAP` and `WINDOW_OVERLAP_MAX_CHARS`, and never back to `start`. */
function overlapOf(segments: readonly NumberedSegment[], start: number, end: number): number {
  let repeated = 0;
  let size = 0;
  while (repeated < WINDOW_OVERLAP && end - repeated > start) {
    size += segments[end - repeated]?.text.length ?? 0;
    if (size > WINDOW_OVERLAP_MAX_CHARS) break;
    repeated += 1;
  }
  return repeated;
}

/** The windows over the segments `from` to `to` of one part, as indexes into `segments`. */
function rangesOf(segments: readonly NumberedSegment[], from: number, to: number, maxChars: number): { first: number; last: number }[] {
  const ranges: { first: number; last: number }[] = [];
  let start = from;
  while (start <= to) {
    let end = start;
    let size = segments[start]?.text.length ?? 0;
    while (end + 1 <= to && size + (segments[end + 1]?.text.length ?? 0) <= maxChars) {
      end += 1;
      size += segments[end]?.text.length ?? 0;
    }
    ranges.push({ first: start, last: end });
    if (end >= to) break;
    start = end + 1 - overlapOf(segments, start, end);
  }
  return ranges;
}

/**
 * Windows of at most `maxChars`, each but the first of a part repeating up to `WINDOW_OVERLAP` segments. A window
 * never spans two parts (D436): the text of a mail and each of its attachments are cut apart, since a quote across
 * their seam counts nowhere (D414).
 */
export function windowsOf(segments: readonly NumberedSegment[], maxChars = WINDOW_MAX_CHARS): WindowBounds[] {
  const ranges: { first: number; last: number }[] = [];
  let from = 0;
  while (from < segments.length) {
    let to = from;
    while (to + 1 < segments.length && partOf(segments[to + 1]) === partOf(segments[from])) to += 1;
    ranges.push(...rangesOf(segments, from, to, maxChars));
    from = to + 1;
  }
  return ranges.map((r, i) => ({
    index: i + 1,
    count: ranges.length,
    first: segments[r.first]?.n ?? 1,
    last: segments[r.last]?.n ?? 1,
  }));
}

export function segmentsIn(segments: readonly NumberedSegment[], bounds: Pick<WindowBounds, "first" | "last">): NumberedSegment[] {
  return segments.filter((s) => s.n >= bounds.first && s.n <= bounds.last);
}
