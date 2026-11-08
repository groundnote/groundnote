/**
 * Reads the Q17 frame and single proposals from the scope files of a practice run, read-only. The frame
 * is every first version of a `rule` or `note` (the kinds the one-off check reads); what a person sees
 * of one is its statement, quote, speaker, date and the quote in its window, never a detector output.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { JAMIE_WINDOW_S, chatContext, type SpokenSegment } from "../../src/domain/quote-check.js";

type Db = Database.Database;

export interface Frame {
  hits: string[];
  nonHits: string[];
}

export interface ContextLine {
  speaker: string | null;
  text: string;
}

export interface ProposalView {
  ref: string;
  kind: string;
  statement: string;
  quote: string;
  speaker: string | null;
  saidAt: string;
  source: { kind: string; title: string | null; sender: string | null };
  /** The quote's surroundings; empty when the quote could not be placed in the source. */
  context: ContextLine[];
}

/** Characters of a mail shown before and after the quote. */
export const MAIL_CONTEXT_CHARS = 500;
const QUOTE_PROBE_WORDS = 6;

function scopeFiles(scopesDir: string): string[] {
  return readdirSync(scopesDir)
    .filter((name) => name.endsWith(".sqlite"))
    .sort()
    .map((name) => join(scopesDir, name));
}

function open(path: string): Db {
  return new Database(path, { readonly: true, fileMustExist: true });
}

/** Rule ids carry their scope (`<scope>-<nnnn>`), so a ref is the id alone. */
function scopeOf(ref: string): string {
  const at = ref.lastIndexOf("-");
  if (at <= 0) throw new Error("ref without scope");
  return ref.slice(0, at);
}

export function readFrame(scopesDir: string): Frame {
  const hits: string[] = [];
  const nonHits: string[] = [];
  for (const path of scopeFiles(scopesDir)) {
    const db = open(path);
    try {
      const rows = db
        .prepare(
          `SELECT v.rule_id AS ref, EXISTS (SELECT 1 FROM json_each(c.exceptions) e WHERE e.value = 'one-off') AS hit
           FROM rule_version v JOIN classification c ON c.rule_id = v.rule_id AND c.version = v.version
           WHERE v.version = 1 AND v.kind IN ('rule','note')`,
        )
        .all() as { ref: string; hit: number }[];
      for (const row of rows) (row.hit === 1 ? hits : nonHits).push(row.ref);
    } finally {
      db.close();
    }
  }
  return { hits: hits.sort(), nonHits: nonHits.sort() };
}

interface Row {
  kind: string;
  statement: string;
  quote: string;
  speaker: string | null;
  said_at: string;
  timestamp_s: number | null;
  source_id: string;
  source_kind: string;
  title: string | null;
  sender: string | null;
  excerpt: string | null;
}

/** C0 and C1 controls but line break and tab, DEL included: stored text never steers the terminal. */
function isControl(code: number): boolean {
  return (code <= 0x1f && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f);
}

/** Source text as plain characters, before the tool adds its own styling. */
export function printable(text: string): string {
  let out = "";
  for (const char of text) if (!isControl(char.codePointAt(0) ?? 0)) out += char;
  return out;
}

const printableOrNull = (text: string | null): string | null => (text === null ? null : printable(text));

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** The start of the quote's first words in `text`, across any punctuation or line break; -1 if absent. */
export function locate(text: string, quote: string): number {
  const words = quote.split(/[^\p{L}\p{N}]+/u).filter((w) => w !== "").slice(0, QUOTE_PROBE_WORDS);
  if (words.length === 0) return -1;
  const pattern = new RegExp(words.map(escape).join("[^\\p{L}\\p{N}]+"), "iu");
  return pattern.exec(text)?.index ?? -1;
}

/** Up to `chars` on each side of the quote, cut at whole lines where it can. */
export function mailWindow(excerpt: string, quote: string, chars = MAIL_CONTEXT_CHARS): ContextLine[] {
  const at = locate(excerpt, quote);
  if (at === -1) return [];
  const start = Math.max(0, at - chars);
  const lineStart = excerpt.indexOf("\n", start);
  const from = start === 0 || lineStart === -1 || lineStart >= at ? start : lineStart + 1;
  const stop = Math.min(excerpt.length, at + quote.length + chars);
  const lineEnd = excerpt.lastIndexOf("\n", stop);
  const to = stop === excerpt.length || lineEnd <= at + quote.length ? stop : lineEnd;
  return [{ speaker: null, text: excerpt.slice(from, to).trim() }];
}

function segmentsOf(db: Db, row: Row): SpokenSegment[] {
  if (row.source_kind === "jamie" && row.timestamp_s !== null) {
    return db
      .prepare("SELECT n, start_s, speaker, text FROM current_source_segment WHERE source_id = ? AND start_s BETWEEN ? AND ? ORDER BY n")
      .all(row.source_id, row.timestamp_s - JAMIE_WINDOW_S, row.timestamp_s + JAMIE_WINDOW_S) as SpokenSegment[];
  }
  return db.prepare("SELECT n, start_s, speaker, text FROM current_source_segment WHERE source_id = ? ORDER BY n").all(row.source_id) as SpokenSegment[];
}

function contextOf(db: Db, row: Row): ContextLine[] {
  const lines = row.source_kind === "mail"
    ? mailWindow(row.excerpt ?? "", row.quote)
    : row.source_kind === "manual"
      ? []
      : chatContext(segmentsOf(db, row), row.quote).map((s) => ({ speaker: s.speaker, text: s.text }));
  return lines.map((l) => ({ speaker: printableOrNull(l.speaker), text: printable(l.text) }));
}

export function readProposal(scopesDir: string, ref: string): ProposalView {
  const db = open(join(scopesDir, `${scopeOf(ref)}.sqlite`));
  try {
    const row = db
      .prepare(
        `SELECT v.kind, v.statement, v.quote, v.speaker, v.said_at, v.timestamp_s, v.source_id,
                s.kind AS source_kind, s.title, s.sender, s.excerpt
         FROM rule_version v JOIN current_source s ON s.id = v.source_id
         WHERE v.rule_id = ? AND v.version = 1`,
      )
      .get(ref) as Row | undefined;
    if (row === undefined) throw new Error("ref not in the scope file");
    return {
      ref,
      kind: row.kind,
      statement: printable(row.statement),
      quote: printable(row.quote),
      speaker: printableOrNull(row.speaker),
      saidAt: row.said_at,
      source: { kind: row.source_kind, title: printableOrNull(row.title), sender: printableOrNull(row.sender) },
      context: contextOf(db, row),
    };
  } finally {
    db.close();
  }
}

export interface ShownLine {
  speaker: string | null;
  before: string;
  /** The quoted part of the line, empty when the line does not hold the quote's start. */
  quoted: string;
  after: string;
}

/** Characters of one line shown around the quote, or from its start when it holds no quote. */
export const LINE_CHARS = 600;

function clipped(line: ContextLine, quote: string): ShownLine & { hit: boolean } {
  const at = locate(line.text, quote);
  if (at === -1) {
    const text = line.text.length > LINE_CHARS ? `${line.text.slice(0, LINE_CHARS)} …` : line.text;
    return { speaker: line.speaker, before: text, quoted: "", after: "", hit: false };
  }
  const end = Math.min(line.text.length, at + quote.length);
  const from = Math.max(0, at - LINE_CHARS / 2);
  const to = Math.min(line.text.length, end + LINE_CHARS / 2);
  return {
    speaker: line.speaker,
    before: `${from > 0 ? "… " : ""}${line.text.slice(from, at)}`,
    quoted: line.text.slice(at, end),
    after: `${line.text.slice(end, to)}${to < line.text.length ? " …" : ""}`,
    hit: true,
  };
}

/** The line with the quote and its neighbours, alternating outwards until `budget` characters are spent. */
export function shownContext(context: readonly ContextLine[], quote: string, budget: number): ShownLine[] {
  const lines = context.map((line) => clipped(line, quote));
  const centre = Math.max(0, lines.findIndex((l) => l.hit));
  const size = (l: ShownLine): number => l.before.length + l.quoted.length + l.after.length;
  const first = lines[centre];
  if (first === undefined) return [];
  const shown: ShownLine[] = [first];
  let left = budget - size(first);
  for (let d = 1; left > 0 && (centre - d >= 0 || centre + d < lines.length); d++) {
    const before = lines[centre - d];
    if (before !== undefined && left > 0) {
      shown.unshift(before);
      left -= size(before);
    }
    const after = lines[centre + d];
    if (after !== undefined && left > 0) {
      shown.push(after);
      left -= size(after);
    }
  }
  return shown.map(({ speaker, before, quoted, after }) => ({ speaker, before, quoted, after }));
}
