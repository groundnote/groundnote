import { CONTEXT_MARK, headerFields, QUOTE_MARK } from "./kinds/support-window.js";
import { endOfMatch, MAX_PROBE_CHARS, MIN_QUOTE_CHARS, normalizeQuote, searchPattern, type WorkBudget } from "./quote-check.js";
import type { SourceVersion } from "./source-read.js";

/** Normalized characters evidence from the window's header needs, unless it is a whole field; a title is short. */
const MIN_HEADER_CHARS = 8;

/** Where evidence stands in a stored source version: `[start, end)` in UTF-16 code units of the named text. */
export interface EvidencePosition {
  field: "text" | "sender" | "title" | "occurred_at";
  /** The segment `n` for `text` of a source with segments, else null. */
  segment: number | null;
  start: number;
  end: number;
}

/** A stored text as the window shows it: `label` (a speaker, `From:`) is shown before it and is no part of it. */
interface Piece {
  field: EvidencePosition["field"];
  segment: number | null;
  label: string;
  text: string;
}

interface Word {
  piece: number;
  /** Place in the piece's text; null for a word of its label. */
  at: { start: number; end: number } | null;
}

interface Stream {
  /** The normalized words, each between two spaces. */
  joined: string;
  starts: number[];
  words: Word[];
}

/** A hyphen at a line end between letters, also before a mail marker of the next line. */
const LINE_END_HYPHEN = /(?<=\p{L})[-­‐‑][ \t]*\r?\n[ \t>]*(?=\p{L})/gu;
/** Stands for a joined hyphen with its line break, so every offset stays; dropped from the word. */
const JOINED = "\u{E000}";
/** A run of word characters. `>` and `|` split too: mail markers, the window's marks and its header are layout, not wording. */
const RUN = /[^\s\p{P}"'`´‹›«»„“”‚‘’>|]+/gu;
const PLAIN_WORD = /^[A-Za-z0-9]+$/;

const normalizedRun = (run: string): string => (PLAIN_WORD.test(run) ? run.toLowerCase() : normalizeQuote(run.replaceAll(JOINED, "")).replaceAll(" ", ""));

/** The words of the pieces as `checkQuote` reads a text (case, punctuation and layout aside), each with its raw place. */
function streamOf(pieces: readonly Piece[], joinHyphens: boolean): Stream {
  const parts: string[] = [];
  const stream: Stream = { joined: "", starts: [], words: [] };
  let length = 1;
  pieces.forEach((piece, index) => {
    const raw = `${piece.label}${piece.text}`;
    const read = joinHyphens ? raw.replace(LINE_END_HYPHEN, (match) => JOINED.repeat(match.length)) : raw;
    for (const match of read.matchAll(RUN)) {
      const word = normalizedRun(match[0]);
      if (word === "") continue;
      const start = match.index - piece.label.length;
      stream.words.push({ piece: index, at: start < 0 ? null : { start, end: start + match[0].length } });
      stream.starts.push(length);
      parts.push(word);
      length += word.length + 1;
    }
  });
  stream.joined = ` ${parts.join(" ")} `;
  return stream;
}

/** The index of the first word of the first run of `wanted` in `text`, whole words only; -1 without one or with a spent budget. */
function runAt(text: Stream, wanted: Stream, budget: WorkBudget): number {
  if (wanted.words.length === 0) return -1;
  const stop = endOfMatch(text.joined, searchPattern(wanted.joined), budget, { codes: null });
  if (stop < 0) return -1;
  return text.starts.findLastIndex((start) => start <= stop - wanted.joined.length + 1);
}

const textPiece = (text: string): Piece => ({ field: "text", segment: null, label: "", text });

/** The source's text as a window shows it: each segment with its speaker in `n` order, else the mail text. */
function bodyPieces(source: SourceVersion): Piece[] {
  if (source.segments.length === 0) return source.excerpt === null ? [] : [textPiece(source.excerpt)];
  return [...source.segments].sort((a, b) => a.n - b.n).map((s) => ({ field: "text", segment: s.n, label: `${s.speaker ?? "unknown speaker"}: `, text: s.text }));
}

/**
 * The run as a position: its words in the first piece it has words of. A run that crosses into the next segment or field
 * ends with that piece. Null when only labels match or too little of the text does.
 */
function positionOf(pieces: readonly Piece[], stream: Stream, first: number, count: number): EvidencePosition | null {
  const run = stream.words.slice(first, first + count).flatMap((word, i) => (word.at === null ? [] : [{ ...word.at, piece: word.piece, index: first + i }]));
  const begin = run[0];
  if (begin === undefined) return null;
  const piece = pieces[begin.piece];
  const last = run.findLast((word) => word.piece === begin.piece);
  if (piece === undefined || last === undefined) return null;
  const chars = run.reduce((sum, word) => sum + (stream.starts[word.index + 1] ?? stream.joined.length) - (stream.starts[word.index] ?? 0), -1);
  const whole = stream.words.every((word) => word.piece !== begin.piece || word.at === null || run.some((r) => r.start === word.at?.start && r.piece === begin.piece));
  const enough = piece.field === "text" ? chars >= MIN_QUOTE_CHARS : chars >= MIN_HEADER_CHARS || whole;
  return enough ? { field: piece.field, segment: piece.segment, start: begin.start, end: last.end } : null;
}

/**
 * Where `evidence` stands in the stored source version, bound to the window the judge saw: a word-for-word run of the
 * window's text or of its header (sender, title, date), layout, case and punctuation aside, so a line the mail or the
 * window wraps is found too. The window's own place in the source gives the position, so wording repeated elsewhere in the
 * source is not named instead. Linear searches on one budget; a spent budget finds nothing.
 */
export function locateEvidence(source: SourceVersion, window: string, evidence: string, budget: WorkBudget = { left: MAX_PROBE_CHARS }): EvidencePosition | null {
  const [, ...lines] = window.split("\n");
  const shown = lines.map((line) => (line.startsWith(QUOTE_MARK) || line.startsWith(CONTEXT_MARK) ? line.slice(QUOTE_MARK.length) : line)).join("\n");
  const body = bodyPieces(source);
  for (const joinHyphens of [false, true]) {
    const wanted = streamOf([textPiece(evidence)], joinHyphens);
    const seen = streamOf([textPiece(shown)], joinHyphens);
    const inWindow = runAt(seen, wanted, budget);
    if (inWindow < 0) continue;
    const stored = streamOf(body, joinHyphens);
    const windowAt = runAt(stored, seen, budget);
    if (windowAt < 0) continue;
    const position = positionOf(body, stored, windowAt + inWindow, wanted.words.length);
    if (position !== null) return position;
  }
  const header: Piece[] = headerFields(source).map(({ field, label, text }) => ({ field, segment: null, label, text }));
  const wanted = streamOf([textPiece(evidence)], false);
  const stream = streamOf(header, false);
  const at = runAt(stream, wanted, budget);
  return at < 0 ? null : positionOf(header, stream, at, wanted.words.length);
}
