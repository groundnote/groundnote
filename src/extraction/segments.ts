import { hasWording } from "../domain/quote-check.js";
import type { SourceVersion } from "../domain/source-read.js";

/**
 * The numbered segments of a source version and the windows over them (docs/memory.md §2). Both are a
 * pure function of the stored version, so the claim and the check of a result cut the same windows.
 */

/** Characters of segment text per window; a meeting of an hour is two or three windows. */
export const WINDOW_MAX_CHARS = 20_000;
/** Segments a window repeats from the end of the one before, so a statement on a seam is seen whole. */
export const WINDOW_OVERLAP = 2;
/** The longest segment text a pack carries (`ContextPack.segments[].text`). */
export const SEGMENT_MAX_CHARS = 10_000;
/**
 * Characters of attachment text one mail gives the extraction at most, two windows (D414): a mail may carry
 * 200 attachments of 2,000,000 characters each. What lies beyond is named, never cut silently.
 */
export const ATTACHMENT_MAX_CHARS_PER_MAIL = 40_000;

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

/** The segments of a version and the attachments over `ATTACHMENT_MAX_CHARS_PER_MAIL` not read in full. */
export interface SourceSegments {
  segments: NumberedSegment[];
  notRead: number[];
}

export interface WindowBounds {
  index: number;
  count: number;
  first: number;
  last: number;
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

/** Prefix of `parts` whose length fits `room`, at a segment boundary. */
function fitting(parts: readonly string[], room: number): string[] {
  const out: string[] = [];
  let left = room;
  for (const part of parts) {
    if (part.length > left) break;
    out.push(part);
    left -= part.length;
  }
  return out;
}

/**
 * The paragraphs of a mail's text, then the paragraphs of each attachment with wording in the order of its `n`
 * (D414), numbered on. Whole attachments while they fit `ATTACHMENT_MAX_CHARS_PER_MAIL`, the first that does not
 * up to the limit; it and every later one are listed in `notRead`.
 */
function mailSegments(version: SourceVersion): SourceSegments {
  const segments: NumberedSegment[] = (version.excerpt === null ? [] : paragraphs(version.excerpt)).map((text, i) => ({
    n: i + 1,
    speaker: version.sender,
    start_s: 0,
    timed: false,
    text,
  }));
  const notRead: number[] = [];
  let room = ATTACHMENT_MAX_CHARS_PER_MAIL;
  for (const attachment of [...version.attachments].sort((a, b) => a.n - b.n)) {
    if (!hasWording(attachment)) continue;
    if (notRead.length > 0) {
      notRead.push(attachment.n);
      continue;
    }
    const parts = paragraphs(attachment.text);
    const taken = fitting(parts, room);
    if (taken.length < parts.length) notRead.push(attachment.n);
    taken.forEach((text, i) => {
      room -= text.length;
      const read: SegmentAttachment = { n: attachment.n, filename: attachment.filename, origin: attachment.text_origin, part: i + 1 };
      segments.push({ n: segments.length + 1, speaker: null, start_s: 0, timed: false, text, attachment: read });
    });
  }
  return { segments, notRead };
}

/**
 * Segments of a version: the stored segments of a meeting or chat, else the paragraphs of its text, and for a
 * mail its attachments with wording after them (D414, lifts D313).
 */
export function sourceSegments(version: SourceVersion): SourceSegments {
  if (version.segments.length > 0) {
    let n = 0;
    const segments = version.segments.flatMap((segment) =>
      chunks(segment.text).map((text) => {
        n += 1;
        return { n, speaker: segment.speaker ?? null, start_s: segment.start_s, timed: true, text };
      }),
    );
    return { segments, notRead: [] };
  }
  if (version.kind === "mail") return mailSegments(version);
  if (version.excerpt === null) return { segments: [], notRead: [] };
  return { segments: paragraphs(version.excerpt).map((text, i) => ({ n: i + 1, speaker: version.sender, start_s: 0, timed: false, text })), notRead: [] };
}

export function segmentsOf(version: SourceVersion): NumberedSegment[] {
  return sourceSegments(version).segments;
}

/** Windows of at most `WINDOW_MAX_CHARS`, each but the first repeating `WINDOW_OVERLAP` segments. */
export function windowsOf(segments: readonly NumberedSegment[], maxChars = WINDOW_MAX_CHARS): WindowBounds[] {
  if (segments.length === 0) return [];
  const ranges: { first: number; last: number }[] = [];
  let start = 0;
  while (start < segments.length) {
    let end = start;
    let size = segments[start]?.text.length ?? 0;
    while (end + 1 < segments.length && size + (segments[end + 1]?.text.length ?? 0) <= maxChars) {
      end += 1;
      size += segments[end]?.text.length ?? 0;
    }
    ranges.push({ first: start, last: end });
    if (end + 1 >= segments.length) break;
    start = Math.max(start + 1, end + 1 - WINDOW_OVERLAP);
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
