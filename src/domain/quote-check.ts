import type { Db } from "../db/connection.js";
import { boundCombining } from "../security/combining.js";
import { charCount } from "../search/terms.js";
import { sourceRef } from "./ids.js";
import { hasTombstone } from "./source-read.js";

/** Minimum length of a normalized `jamie`/`mail` quote (section 6.3). */
export const MIN_QUOTE_CHARS = 20;
/** Half width of the transcript window around `timestamp_s`, in seconds. */
export const JAMIE_WINDOW_S = 120;
export const MAX_WINDOW_CHARS = 50_000;

const PUNCTUATION_OR_QUOTE = /[\p{P}"'`´‹›«»„“”‚‘’]/gu;
const WHITESPACE = /\s+/gu;
/** `>` is a symbol, not punctuation, so a mail's quoting marks would stay in the normalized text. */
const MAIL_MARKER = /^[ \t]*(?:>[ \t]*)+/gmu;
const LINE_END_HYPHEN = /(?<=\p{L})[-­‐‑][ \t]*\r?\n[ \t]*(?=\p{L})/gu;
const ELLIPSIS = /…|\.{3,}/u;

/** NFKC → lowercase → punctuation and quote characters to spaces → collapse whitespace → trim. */
export function normalizeQuote(text: string): string {
  return boundCombining(text)
    .normalize("NFKC")
    .toLowerCase()
    .replace(PUNCTUATION_OR_QUOTE, " ")
    .replace(WHITESPACE, " ")
    .trim();
}

/**
 * The normalized forms one text may be read as (§15.4a): without mail markers, and with a hyphen at
 * a line end kept as a word break or read as joining the word (`Zu-⏎sage` is `zu sage` and `zusage`).
 */
export function readings(text: string): string[] {
  const unmarked = text.replace(MAIL_MARKER, "");
  const joined = unmarked.replace(LINE_END_HYPHEN, "");
  return joined === unmarked ? [normalizeQuote(unmarked)] : [normalizeQuote(unmarked), normalizeQuote(joined)];
}

/** The two ways a stored text is read, each to one normalized form, in the order of `readings`. */
const SEGMENT_READINGS: readonly ((text: string) => string)[] = [
  (text) => normalizeQuote(text.replace(MAIL_MARKER, "")),
  (text) => normalizeQuote(text.replace(MAIL_MARKER, "").replace(LINE_END_HYPHEN, "")),
];

export interface WindowSegment {
  n: number;
  start_s: number;
  text: string;
}

export interface SpokenSegment extends WindowSegment {
  speaker: string | null;
}

function inWindow(segment: WindowSegment, timestampS: number): boolean {
  return segment.start_s >= timestampS - JAMIE_WINDOW_S && segment.start_s <= timestampS + JAMIE_WINDOW_S;
}

function byN<T extends WindowSegment>(segments: readonly T[]): T[] {
  return [...segments].sort((a, b) => a.n - b.n);
}

const joinTexts = (segments: readonly WindowSegment[]): string => segments.map((s) => s.text).join(" ");

/** Every segment, in `n` order, joined by a space: the haystack of a chat day. */
export function allSegments(segments: readonly WindowSegment[]): string {
  return joinTexts(byN(segments));
}

/**
 * The bounded window of one quote: `core` is the segments in the window, `wide` adds one on either side.
 * Each is one array for all the rules at a timestamp, so `readingsOf` and `quoteSpan` hold their work by it.
 */
export interface JamieWindow<T extends WindowSegment> {
  core: readonly T[];
  neighbours: readonly (readonly T[])[];
  wide: readonly T[];
}

/**
 * Finds the window of a timestamp in the segments of one version. Null for none, and over the bound of
 * `windowSegments`, the neighbours included: there no quote holds, whoever asks.
 */
export function jamieWindows<T extends WindowSegment>(segments: readonly T[]): (timestampS: number) => JamieWindow<T> | null {
  const sorted = byN(segments);
  const known = new Map<string, JamieWindow<T> | null>();
  return (timestampS) => {
    const first = sorted.findIndex((s) => inWindow(s, timestampS));
    if (first < 0) return null;
    const last = sorted.findLastIndex((s) => inWindow(s, timestampS));
    const key = `${String(first)}:${String(last)}`;
    const held = known.get(key);
    if (held !== undefined) return held;
    const wide = sorted.slice(Math.max(first - 1, 0), last + 2);
    const chars = wide.reduce((sum, s) => sum + s.text.length, 0);
    const neighbours = [sorted[first - 1], sorted[last + 1]].flatMap((s) => (s === undefined ? [] : [[s]]));
    const window = chars > MAX_WINDOW_CHARS ? null : { core: sorted.slice(first, last + 1), neighbours, wide };
    known.set(key, window);
    return window;
  };
}

interface HeldReadings {
  texts: string[];
  decoded: DecodedText[];
}

const heldReadings = new WeakMap<readonly WindowSegment[], HeldReadings>();

function readingsOf(segments: readonly WindowSegment[]): HeldReadings {
  const known = heldReadings.get(segments);
  if (known !== undefined) return known;
  const texts = readings(joinTexts(segments));
  const held = { texts, decoded: texts.map(() => ({ codes: null })) };
  heldReadings.set(segments, held);
  return held;
}

function holds(segments: readonly WindowSegment[], patterns: readonly SearchPattern[], budget: WorkBudget): boolean {
  const { texts, decoded } = readingsOf(segments);
  return texts.some((text, i) => patterns.some((p) => searchWithin(text, p, budget, decoded[i])));
}

const wantedReadings = (quote: string): string[] => readings(quote).filter((w) => charCount(w) >= MIN_QUOTE_CHARS);

/** Whether a jamie quote is in its window after normalization, or runs one segment past it and overlaps it (section 6.3, 15.4a). */
export function quoteInWindow(quote: string, window: JamieWindow<WindowSegment> | null): boolean {
  const patterns = wantedReadings(quote).map(searchPattern);
  if (window === null || patterns.length === 0) return false;
  const budget: WorkBudget = { left: MAX_PROBE_CHARS };
  if (holds(window.core, patterns, budget)) return true;
  if (window.neighbours.some((neighbour) => holds(neighbour, patterns, budget))) return false;
  return holds(window.wide, patterns, budget);
}

/** A chat day in one reading, with where each segment stands in it. */
interface JoinedReading {
  joined: string;
  parts: { n: number; start: number; end: number }[];
  decoded: DecodedText;
}

/** By array, because a refresh asks for all rules of a source about the same segments; the day is normalized once. */
const joinedReadings = new WeakMap<readonly WindowSegment[], (JoinedReading | undefined)[]>();

function joinedReading(segments: readonly WindowSegment[], form: number): JoinedReading {
  const known = joinedReadings.get(segments) ?? [];
  joinedReadings.set(segments, known);
  const held = known[form];
  if (held !== undefined) return held;
  const reading = SEGMENT_READINGS[form];
  if (reading === undefined) throw new Error(`no reading ${String(form)}`);
  const made = joined(byN(segments).map((segment) => ({ n: segment.n, text: reading(segment.text) })));
  known[form] = made;
  return made;
}

/** The non-empty texts joined by a space, as the words of a quote run on over a segment end. */
function joined(lines: readonly { n: number; text: string }[]): JoinedReading {
  const parts: JoinedReading["parts"] = [];
  const texts: string[] = [];
  let at = 0;
  for (const { n, text } of lines) {
    if (text === "") continue;
    parts.push({ n, start: at, end: at + text.length });
    texts.push(text);
    at += text.length + 1;
  }
  return { joined: texts.join(" "), parts, decoded: { codes: null } };
}

/** Where a quote stands; `again` when it stands a second time, or when the budget ran out looking. */
export interface LocatedSpan {
  first: number;
  last: number;
  again: boolean;
}

function spanIn(reading: JoinedReading, wanted: readonly string[], budget: WorkBudget, lookAgain: boolean): LocatedSpan | null {
  for (const w of wanted) {
    const pattern = searchPattern(w);
    const end = endOfMatch(reading.joined, pattern, budget, reading.decoded);
    if (end < 0) continue;
    const at = end - w.length;
    const last = end - 1;
    const first = reading.parts.find((p) => at >= p.start && at < p.end);
    const final = reading.parts.find((p) => last >= p.start && last < p.end);
    if (first === undefined || final === undefined) throw new Error("a quote cannot start or end on a separator");
    const again = lookAgain && (endOfMatch(reading.joined, pattern, budget, reading.decoded, end) >= 0 || budget.left <= 0);
    return { first: first.n, last: final.n, again };
  }
  return null;
}

/**
 * First and last segment `n` the quote touches, in `n` order, or null. Each segment is read by itself,
 * unlike the forms of the whole day: a mail marker at the start of a segment goes here and stays there,
 * so the two can differ where a quote crosses a segment end. A quote that occurs twice counts at its
 * first occurrence.
 */
export function quoteSpan(segments: readonly WindowSegment[], quote: string): { first: number; last: number } | null {
  const wanted = wantedReadings(quote);
  const budget: WorkBudget = { left: MAX_PROBE_CHARS };
  for (const form of SEGMENT_READINGS.keys()) {
    const span = spanIn(joinedReading(segments, form), wanted, budget, false);
    if (span !== null) return { first: span.first, last: span.last };
  }
  return null;
}

/**
 * `quoteSpan` over the stored `lines` forms of a chat version, so a right quote does not normalize the
 * whole day. A form over the budget ends the search like a spent budget.
 */
export function spanSearch(db: Db, sourceId: string, version: number): (quote: string) => { first: number; last: number } | null {
  const locate = locatedSpans(db, sourceId, version);
  return (quote) => {
    const span = locate(quote);
    return span === null ? null : { first: span.first, last: span.last };
  };
}

/**
 * `spanSearch` that also tells whether the quote stands a second time in the form it was found in, on the
 * same budget and without reading anything more: a quote with two places has no one window around it.
 */
export function locatedSpans(db: Db, sourceId: string, version: number, probeChars = MAX_PROBE_CHARS): (quote: string) => LocatedSpan | null {
  const sizes = db
    .prepare("SELECT form, octet_length(value) AS bytes FROM source_reading WHERE source_id = ? AND version = ? AND form IN ('lines', 'lines_joined') ORDER BY form")
    .all(sourceId, version) as { form: string; bytes: number }[];
  const loaded = new Map<string, JoinedReading>();
  const load = (form: string): JoinedReading => {
    const known = loaded.get(form);
    if (known !== undefined) return known;
    const value = db.prepare("SELECT value FROM source_reading WHERE source_id = ? AND version = ? AND form = ?").pluck().get(sourceId, version, form) as string;
    const reading = joined(value.split("\n").map((text, i) => ({ n: i + 1, text })));
    loaded.set(form, reading);
    return reading;
  };
  return (quote) => {
    const wanted = wantedReadings(quote);
    const budget: WorkBudget = { left: probeChars };
    for (const { form, bytes } of sizes) {
      if (bytes > budget.left) return null;
      const span = spanIn(load(form), wanted, budget, true);
      if (span !== null) return span;
    }
    return null;
  };
}

/** Segments shown on each side of a quoted chat span (docs/feeders.md §7). */
export const CHAT_CONTEXT_SEGMENTS = 5;

/** The quoted span of a chat day with its context, in `n` order; nothing when the quote is not located. */
export function chatContext<T extends WindowSegment>(segments: readonly T[], quote: string): T[] {
  const span = quoteSpan(segments, quote);
  if (span === null) return [];
  const ordered = [...segments].sort((a, b) => a.n - b.n);
  const first = ordered.findIndex((s) => s.n === span.first);
  const last = ordered.findIndex((s) => s.n === span.last);
  return ordered.slice(Math.max(0, first - CHAT_CONTEXT_SEGMENTS), last + CHAT_CONTEXT_SEGMENTS + 1);
}

export type QuoteCause = "too-short" | "ellipsis" | "dense-window" | "outside-window" | "segment-boundary" | "omission" | "line-break" | "no-match";

/** Enums and numbers only: a refusal never carries source text (D133). */
export interface QuoteDiagnosis {
  cause: QuoteCause;
  matched: "none" | "part" | "most";
  failed_part: "start" | "middle" | "end" | null;
  closest: { segment: number; start_s: number } | { line: number } | null;
}

/** The next step per cause, in the words an agent can follow. */
export const QUOTE_REMEDY: Readonly<Record<QuoteCause, string>> = {
  "too-short": "The quote has fewer than 20 characters once punctuation is gone. Quote a longer passage.",
  ellipsis: "A quote is word for word, so it cannot contain an ellipsis. Quote one continuous passage, or file one proposal per passage.",
  "dense-window": "This part of the transcript holds too much text to check a quote against. Do not retry; tell the person.",
  "outside-window": "The passage is in this transcript, but more than two minutes from timestamp_s. Set timestamp_s to where it is said.",
  "segment-boundary": "The quote crosses from one segment to the next with words the transcript does not have there, such as a speaker name. Quote only the spoken words.",
  omission: "Parts of the quote are in the source, but it leaves out words between them. Quote one continuous passage.",
  "line-break": "The words are in the source but split differently, usually by a line break inside a word. Quote a passage without that break.",
  "no-match": "The quote is not in the source. Copy it word for word from the stored text; do not paraphrase or translate.",
};

/** A line or a segment; `place` is a call, because a stored one looks its `start_s` up only for the best run. */
export interface Unit {
  at: number;
  words: string[];
  place: () => QuoteDiagnosis["closest"];
}

export interface WorkBudget {
  left: number;
}

interface Run {
  quoteStart: number;
  textStart: number;
  length: number;
}

const MAX_TEXT_WORDS = 50_000;
/** About as much as `MAX_TEXT_WORDS` has words to fill; a longer text is not located to its end. */
const MAX_LOCATING_BYTES = 300_000;
/** Bounds the work per quote word in a text full of repeats. */
const MAX_POSITIONS = 200;
/** Word comparisons per diagnosis; repeated words stop here, and the answer is the best run so far. */
export const MAX_COMPARISONS = 200_000;
const MIN_SHARE = 0.25;
const MOST_SHARE = 0.75;

export const wordsOf = (text: string): string[] => {
  const normalized = normalizeQuote(text.replace(MAIL_MARKER, ""));
  return normalized === "" ? [] : normalized.split(" ");
};

export function segmentUnits(segments: readonly WindowSegment[]): Unit[] {
  return byN(segments).map((s) => ({ at: s.n, words: wordsOf(s.text), place: () => ({ segment: s.n, start_s: s.start_s }) }));
}

/** The longest run of `quote[from, to)` that appears in `text[textFrom, textTo)`. */
export function longestRun(quote: readonly string[], from: number, to: number, text: readonly string[], index: ReadonlyMap<string, number[]>, textFrom: number, textTo: number, budget: WorkBudget): Run | null {
  let best: Run | null = null;
  for (let q = from; q < to; q++) {
    for (const start of index.get(quote[q] ?? "") ?? []) {
      if (budget.left <= 0) return best;
      budget.left--;
      if (start < textFrom || start >= textTo) continue;
      let length = 0;
      while (q + length < to && start + length < textTo && quote[q + length] === text[start + length] && budget.left > 0) {
        length++;
        budget.left--;
      }
      if (best === null || length > best.length) best = { quoteStart: q, textStart: start, length };
    }
  }
  return best;
}

export function indexOf(words: readonly string[]): Map<string, number[]> {
  const index = new Map<string, number[]>();
  words.forEach((word, i) => {
    const positions = index.get(word);
    if (positions === undefined) index.set(word, [i]);
    else if (positions.length < MAX_POSITIONS) positions.push(i);
  });
  return index;
}

function bucket(share: number): QuoteDiagnosis["matched"] {
  if (share < MIN_SHARE) return "none";
  return share < MOST_SHARE ? "part" : "most";
}

/**
 * Why a quote failed (§15.4a). `canLocate` is the `read` right. Without it, only what the quote
 * itself shows is reported: any answer computed from the stored text would let a grant that may not
 * read the source test guesses against it, without leaving a proposal behind (D133). `loadUnits` is a
 * call: without `canLocate` nothing of the stored text may be read at all.
 */
export function diagnose(quote: string, kind: StoredKind, canLocate: boolean, loadUnits: () => Unit[]): QuoteDiagnosis {
  const quiet = (cause: QuoteCause): QuoteDiagnosis => ({ cause, matched: "none", failed_part: null, closest: null });
  const wanted = wordsOf(quote);
  if (charCount(wanted.join(" ")) < MIN_QUOTE_CHARS) return quiet("too-short");
  const ellipsis = ELLIPSIS.test(quote);
  if (!canLocate) return quiet(ellipsis ? "ellipsis" : "no-match");

  const units = loadUnits();
  const unitOf: number[] = [];
  const text: string[] = [];
  units.forEach((unit, u) => {
    for (const word of unit.words) {
      if (text.length >= MAX_TEXT_WORDS) return;
      text.push(word);
      unitOf.push(u);
    }
  });
  const index = indexOf(text);
  const budget: WorkBudget = { left: MAX_COMPARISONS };
  const best = longestRun(wanted, 0, wanted.length, text, index, 0, text.length, budget);
  const share = best === null ? 0 : best.length / wanted.length;

  const before = best === null ? null : longestRun(wanted, 0, best.quoteStart, text, index, 0, best.textStart, budget);
  const after = best === null ? null : longestRun(wanted, best.quoteStart + best.length, wanted.length, text, index, best.textStart + best.length, text.length, budget);
  const minPart = Math.max(2, Math.ceil(wanted.length * 0.2));
  const second = [before, after].find((r) => r !== null && r.length >= minPart) ?? null;
  const cause = ellipsis ? "ellipsis" : causeOf(wanted, text, kind, best, second, unitOf);

  if (best === null || share < MIN_SHARE) return quiet(cause);
  return { cause, matched: bucket(share), failed_part: failedPart(best, second, wanted.length), closest: units[unitOf[best.textStart] ?? -1]?.place() ?? null };
}

/** Where the quote leaves the source: nothing when all of it is there, `middle` when only its ends are. */
function failedPart(best: Run, second: Run | null, words: number): QuoteDiagnosis["failed_part"] {
  const runs = second === null ? [best] : [best, second];
  const coversStart = runs.some((r) => r.quoteStart === 0);
  const coversEnd = runs.some((r) => r.quoteStart + r.length === words);
  if (best.length === words) return null;
  if (coversStart && coversEnd) return "middle";
  return coversStart ? "end" : "start";
}

function causeOf(wanted: readonly string[], text: readonly string[], kind: StoredKind, best: Run | null, second: Run | null, unitOf: readonly number[]): QuoteCause {
  const whole = ` ${text.join(" ")} `;
  const holdsLinearly = (haystack: string, needle: string): boolean => searchWithin(haystack, searchPattern(needle), { left: MAX_PROBE_CHARS });
  if (kind === "jamie" && holdsLinearly(whole, ` ${wanted.join(" ")} `)) return "outside-window";
  // Bounded like a quote: single letters would otherwise test any eleven characters of the source.
  const joined = wanted.join("");
  if (charCount(joined) >= MIN_QUOTE_CHARS && holdsLinearly(whole.replaceAll(" ", ""), joined)) return "line-break";
  if (best === null || second === null) return "no-match";
  const [early, late] = best.textStart < second.textStart ? [best, second] : [second, best];
  const crosses = unitOf[early.textStart + early.length - 1] !== unitOf[late.textStart];
  const adjacent = early.textStart + early.length === late.textStart;
  return kind === "jamie" && crosses && adjacent ? "segment-boundary" : "omission";
}

export type QuoteSource =
  | { kind: "jamie"; id: string; quote: string; timestamp_s: number }
  | { kind: "mail"; id: string; quote: string }
  | { kind: "chat"; id: string; quote: string }
  | { kind: "notion"; id: string; quote: string };

export type QuoteCheck = "found" | "not-found" | "source-unknown";

type StoredKind = QuoteSource["kind"];

/** A stored text as `storeReadings` reads it; for a chat or a jamie source `n` is the stored segment number. */
export type StoredText = { kind: "mail"; excerpt: string } | { kind: "chat" | "jamie" | "notion"; segments: readonly WindowSegment[] };

const lineOf = (text: string): string => wordsOf(text).join(" ");

/** One line per `n`, so a line number is a segment number; `n` has no gap, but only the writer ensures that. */
function segmentLines(segments: readonly WindowSegment[], lineOfSegment: (text: string) => string): string {
  const lines: string[] = [];
  for (const segment of byN(segments)) {
    while (lines.length < segment.n - 1) lines.push("");
    lines.push(lineOfSegment(segment.text));
  }
  return lines.join("\n");
}

/** `quoteSpan`'s second reading, stored only where a hyphen at a line end makes it differ from `lines`. */
function joinedSegmentLines(segments: readonly WindowSegment[], lines: string): string | null {
  const joinedLines = segmentLines(segments, (text) => {
    const unmarked = text.replace(MAIL_MARKER, "");
    const united = unmarked.replace(LINE_END_HYPHEN, "");
    return united === unmarked ? lineOf(text) : normalizeQuote(united);
  });
  return joinedLines === lines ? null : joinedLines;
}

/** A jamie quote is bound to a window, read live, so only the diagnosis needs a form of the whole transcript. */
function readingForms(text: StoredText): [form: string, value: string][] {
  if (text.kind === "jamie") return [["lines", segmentLines(text.segments, lineOf)]];
  const lines = text.kind === "mail" ? text.excerpt.split(/\r?\n/u).map(lineOf).join("\n") : segmentLines(text.segments, lineOf);
  const forms = readings(text.kind === "mail" ? text.excerpt : allSegments(text.segments));
  const joinedLines = text.kind === "chat" || text.kind === "notion" ? joinedSegmentLines(text.segments, lines) : null;
  return [...forms.map((value, i): [string, string] => [i === 0 ? "plain" : "joined", value]), ...(joinedLines === null ? [] : [["lines_joined", joinedLines] as [string, string]]), ["lines", lines]];
}

/** Writes all forms of a new version, or none: the `lines` row stands for the set in `ensureReadings`. */
export function storeReadings(db: Db, sourceId: string, version: number, text: StoredText): void {
  const insert = db.prepare("INSERT INTO source_reading (source_id, version, form, value) VALUES (?, ?, ?, ?)");
  const forms = readingForms(text);
  db.transaction(() => {
    for (const [form, value] of forms) insert.run(sourceId, version, form, value);
  })();
}

function currentVersion(db: Db, sourceId: string): { kind: string; version: number } | undefined {
  return db.prepare("SELECT kind, version FROM current_source WHERE id = ?").get(sourceId) as { kind: string; version: number } | undefined;
}

function storedText(db: Db, sourceId: string, kind: StoredKind): StoredText {
  if (kind !== "mail") {
    return { kind, segments: db.prepare("SELECT n, start_s, text FROM current_source_segment WHERE source_id = ? ORDER BY n").all(sourceId) as WindowSegment[] };
  }
  const excerpt = db.prepare("SELECT excerpt FROM current_source WHERE id = ?").pluck().get(sourceId) as string | null;
  if (excerpt === null) throw new Error(`mail source ${sourceId} has no excerpt`);
  return { kind, excerpt };
}

/**
 * Writes the forms of the current version if they are missing: a file from before migration 0010, or
 * one a restore brought back. Never for a tombstone, whose forms the purge removed for good.
 */
export function ensureReadings(db: Db, sourceId: string): void {
  const current = currentVersion(db, sourceId);
  if (current === undefined || current.kind === "manual") return;
  const present = db.prepare("SELECT 1 FROM source_reading WHERE source_id = ? AND version = ? AND form = 'lines'").get(sourceId, current.version);
  if (present !== undefined || hasTombstone(db, sourceRef(sourceId))) return;
  storeReadings(db, sourceId, current.version, storedText(db, sourceId, current.kind as StoredKind));
}

/** A quote prepared for `searchWithin`: its code units and its failure table. */
export interface SearchPattern {
  anchor: string;
  units: Uint16Array;
  failure: Int32Array;
}

function utf16Units(text: string): Uint16Array {
  const units = new Uint16Array(text.length);
  Buffer.from(units.buffer).write(text, "utf16le");
  return units;
}

/** The length of the longest proper prefix of `units[0..i]` that is also its suffix, for each `i`. */
function failureTable(units: Uint16Array): Int32Array {
  const failure = new Int32Array(units.length);
  let length = 0;
  for (let i = 1; i < units.length; i++) {
    while (length > 0 && units[i] !== units[length]) length = failure[length - 1] ?? 0;
    if (units[i] === units[length]) length++;
    failure[i] = length;
  }
  return failure;
}

/** Short enough that native search stays linear, however self-similar the text. */
const ANCHOR_CHARS = 6;

export function searchPattern(wanted: string): SearchPattern {
  const units = utf16Units(wanted);
  return { anchor: wanted.slice(0, ANCHOR_CHARS), units, failure: failureTable(units) };
}

/** A text's code units, decoded at the first match of an anchor; `searchWithin` fills it, a caller may hold it for the next quote. */
export interface DecodedText {
  codes: Uint16Array | null;
}

/**
 * Knuth-Morris-Pratt, charged one per comparison, jumps of the native search one per character passed.
 * Not `includes`: V8 falls back to quadratic work on a repeating text, 575 ms for a run of 2 MiB against
 * a quote with one other letter in its middle, and it reports no count that a budget could stop. Between
 * the matches of the anchor native search does the work, so ordinary text costs little more than `includes`.
 */
export function searchWithin(text: string, pattern: SearchPattern, budget: WorkBudget, decoded: DecodedText = { codes: null }): boolean {
  return endOfMatch(text, pattern, budget, decoded) >= 0;
}

/** Where the first match from `from` on ends, or -1. */
function endOfMatch(text: string, pattern: SearchPattern, budget: WorkBudget, decoded: DecodedText, from = 0): number {
  const { anchor, units, failure } = pattern;
  const end = text.length;
  let left = budget.left;
  let matched = 0;
  let at = from;
  while (at < end && left > 0) {
    if (matched === 0) {
      const next = text.indexOf(anchor, at);
      if (next < 0) {
        left -= end - at;
        break;
      }
      left -= next - at;
      at = next;
      decoded.codes ??= utf16Units(text);
    }
    const code = decoded.codes?.[at++];
    left--;
    while (matched > 0 && code !== units[matched]) {
      matched = failure[matched - 1] ?? 0;
      left--;
    }
    if (code === units[matched] && ++matched === units.length) {
      budget.left = left;
      return at;
    }
  }
  budget.left = left;
  return -1;
}

/**
 * Characters one probe may compare, deterministically: the same input gets the same answer, and a
 * spent budget is `not-found`. Two forms of the text times two of the quote, each passed at most twice
 * by `searchWithin`, over `source_max_bytes` at its default of 2 MiB, which also bounds the length after
 * NFKC, so such a text cannot run out. Spent in full it costs some 100 ms (5.8 ns a comparison), which is
 * why refused probes have a small bucket of their own (D245).
 */
export const MAX_PROBE_CHARS = 8 * 2 * 1024 * 1024;

/**
 * The search of one version of a mail or a chat day, each form read at most once however many quotes
 * ask, each quote on a budget of its own. A form over what is left of the budget stays unread and ends
 * the search like a spent budget: an old file can hold one far longer than the limit of today allows.
 * Its size comes from `octet_length`, which reads the row's header; `length` stops at a NUL.
 */
export function quoteSearch(db: Db, sourceId: string, version: number): (quote: string) => boolean {
  const sizes = db
    .prepare("SELECT form, octet_length(value) AS bytes FROM source_reading WHERE source_id = ? AND version = ? AND form IN ('plain', 'joined') ORDER BY form DESC")
    .all(sourceId, version) as { form: string; bytes: number }[];
  const loaded = new Map<string, { text: string; decoded: DecodedText }>();
  const load = (form: string): { text: string; decoded: DecodedText } => {
    const known = loaded.get(form);
    if (known !== undefined) return known;
    const text = db.prepare("SELECT value FROM source_reading WHERE source_id = ? AND version = ? AND form = ?").pluck().get(sourceId, version, form) as string;
    const fresh = { text, decoded: { codes: null } };
    loaded.set(form, fresh);
    return fresh;
  };
  return (quote) => {
    const patterns = wantedReadings(quote).map(searchPattern);
    if (patterns.length === 0) return false;
    const budget: WorkBudget = { left: MAX_PROBE_CHARS };
    for (const { form, bytes } of sizes) {
      if (bytes > budget.left) return false;
      const { text, decoded } = load(form);
      if (patterns.some((p) => searchWithin(text, p, budget, decoded))) return true;
    }
    return false;
  };
}

/**
 * The window plus one segment on either side: all a check needs, however long the transcript is.
 * Null over the bound, the neighbours included, and then no quote holds there: the limit counts calls, not their
 * cost, and a grant that stores a transcript chooses how dense it is. Speech fills 240 s with some 5 000.
 */
export function windowSegments(db: Db, sourceId: string, timestampS: number): SpokenSegment[] | null {
  const rows = db
    .prepare(
      `WITH w AS (SELECT min(n) AS lo, max(n) AS hi FROM current_source_segment WHERE source_id = @id AND start_s BETWEEN @from AND @to)
       SELECT n, start_s, speaker, text FROM current_source_segment, w WHERE source_id = @id AND n BETWEEN
         coalesce((SELECT max(n) FROM current_source_segment WHERE source_id = @id AND n < w.lo), w.lo) AND
         coalesce((SELECT min(n) FROM current_source_segment WHERE source_id = @id AND n > w.hi), w.hi)`,
    )
    .iterate({ id: sourceId, from: timestampS - JAMIE_WINDOW_S, to: timestampS + JAMIE_WINDOW_S }) as IterableIterator<SpokenSegment>;
  const segments: SpokenSegment[] = [];
  let chars = 0;
  // Counted here: SQLite's `length()` stops at a NUL, and a stored segment may hold one.
  for (const row of rows) {
    chars += row.text.length;
    if (chars > MAX_WINDOW_CHARS) return null;
    segments.push(row);
  }
  return segments;
}

/** The units of the start of the `lines` form, cut at a whole word. Bytes of a blob: `substr` of text stops at a NUL. */
function storedUnits(db: Db, sourceId: string, version: number, kind: StoredKind): Unit[] {
  const head = db
    .prepare("SELECT substr(CAST(value AS BLOB), 1, ?) FROM source_reading WHERE source_id = ? AND version = ? AND form = 'lines'")
    .pluck()
    .get(MAX_LOCATING_BYTES, sourceId, version) as Buffer | undefined;
  if (head === undefined) return [];
  const whole = head.length < MAX_LOCATING_BYTES ? head : head.subarray(0, Math.max(head.lastIndexOf(0x20), head.lastIndexOf(0x0a), 0));
  const startOf = db.prepare("SELECT start_s FROM current_source_segment WHERE source_id = ? AND n = ?").pluck();
  const units: Unit[] = [];
  whole.toString("utf8").split("\n").forEach((line, i) => {
    if (line === "") return;
    const n = i + 1;
    const place = kind === "mail" ? () => ({ line: n }) : () => ({ segment: n, start_s: startOf.get(sourceId, n) as number });
    units.push({ at: n, words: line.split(" "), place });
  });
  return units;
}

/** The start of a transcript up to the bound and the window, so `outside-window` can look further; the window always counts. */
function locatingUnits(db: Db, sourceId: string, version: number, window: readonly WindowSegment[]): Unit[] {
  const live = segmentUnits(window);
  const inWindow = new Set(live.map((u) => u.at));
  let room = MAX_TEXT_WORDS - live.reduce((sum, u) => sum + u.words.length, 0);
  const before: Unit[] = [];
  for (const unit of storedUnits(db, sourceId, version, "jamie")) {
    if (room <= 0) break;
    if (inWindow.has(unit.at)) continue;
    before.push({ ...unit, words: unit.words.slice(0, room) });
    room -= unit.words.length;
  }
  return [...before, ...live].sort((a, b) => a.at - b.at);
}

/** Checks a `jamie`/`mail`/`chat` quote against the current version of the source stored in the scope. */
export function checkQuote(db: Db, source: QuoteSource): QuoteCheck {
  const current = currentVersion(db, source.id);
  if (current?.kind !== source.kind) return "source-unknown";
  ensureReadings(db, source.id);
  const found = source.kind === "jamie"
    ? quoteInWindow(source.quote, jamieWindows(windowSegments(db, source.id, source.timestamp_s) ?? [])(source.timestamp_s))
    : quoteSearch(db, source.id, current.version)(source.quote);
  return found ? "found" : "not-found";
}

/** The diagnosis of a quote `checkQuote` did not find. Without `canLocate` it reads no text of the source. */
export function diagnoseStoredQuote(db: Db, source: QuoteSource, canLocate: boolean): QuoteDiagnosis {
  const current = currentVersion(db, source.id);
  if (current?.kind !== source.kind) throw new Error(`source ${source.id} vanished inside the transaction`);
  if (!canLocate) return diagnose(source.quote, source.kind, false, () => []);
  ensureReadings(db, source.id);
  if (source.kind !== "jamie") return diagnose(source.quote, source.kind, true, () => storedUnits(db, source.id, current.version, source.kind));
  const window = windowSegments(db, source.id, source.timestamp_s);
  if (window === null) return { cause: "dense-window", matched: "none", failed_part: null, closest: null };
  return diagnose(source.quote, "jamie", true, () => locatingUnits(db, source.id, current.version, window));
}
