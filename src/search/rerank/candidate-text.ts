import type { Db } from "../../db/connection.js";
import { findSecrets } from "../../decision/policy/secrets.js";
import type { Candidate } from "../stage.js";
import type { CandidateFeature } from "./probe.js";

/**
 * The candidate text of stage c under the measurement's probe (docs/search/stages-b-c.md §18.3). Product code on
 * purpose: cuts, the secret filter (D406) and the source of D472 stay here, tested, and never in the runner.
 * `["statement"]` is today's text, the bare statement. Source fields come from the source's current version.
 */

/** Characters of one feature after its label; longer values are cut. */
export const FEATURE_MAX_CHARS = 400;
/** Characters of the context feature: the quote's section and its neighbours, or a window of a mail. */
export const CONTEXT_MAX_CHARS = 900;
/** Sections before and after the quote's section (variant D: neighbours, never a whole transcript). */
export const CONTEXT_NEIGHBOURS = 1;
/** Characters of a mail before and after its quote (variant D: never a whole mail or thread). */
export const MAIL_WINDOW_CHARS = 300;
/** Characters of one item, statement and features together. */
export const ITEM_MAX_CHARS = 2000;

type Column = `rule_version.${string}` | `source.${string}` | `source_segment.${string}` | `source_version.${string}` | `source_version_segment.${string}`;

/**
 * The columns each feature reads. A record over the enum: a new feature does not compile until it names its columns,
 * and with them whether a source's erasure reaches it (S-A, test/search/rerank/candidate-text.test.ts).
 */
export const FEATURE_COLUMNS: Readonly<Record<CandidateFeature, readonly Column[]>> = {
  statement: ["rule_version.statement"],
  source_type: ["source.kind"],
  date_validity: ["rule_version.said_at", "rule_version.valid_from", "rule_version.valid_until", "rule_version.expires_on"],
  speaker_sender: ["rule_version.speaker", "source.sender", "source_version.sender", "source_segment.speaker", "source_version_segment.speaker"],
  subject_title: ["source.title", "source_version.title"],
  quote: ["rule_version.quote"],
  details: ["rule_version.details"],
  context: ["source_segment.text", "source_segment.speaker", "source_version_segment.text", "source_version_segment.speaker", "source.excerpt", "source_version.excerpt"],
  status: ["rule_version.status"],
  superseded: ["rule_version.supersedes", "rule_version.superseded_by"],
};

/** The columns of a version that a tombstone on its source clears (`rule_version_redaction_only`, scope 0006 and 0012); the test reads them from the guard. */
export const SOURCE_REDACTION_CLEARS: ReadonlySet<Column> = new Set(["rule_version.quote", "rule_version.source_link", "rule_version.speaker", "rule_version.details"]);

/** Whether a feature reads the source or a column its erasure clears: then the source is a D472 target, and an erased one gives nothing. */
export function tiedToSource(feature: CandidateFeature): boolean {
  return FEATURE_COLUMNS[feature].some((column) => !column.startsWith("rule_version.") || SOURCE_REDACTION_CLEARS.has(column));
}

interface Row {
  statement: string;
  source_id: string;
  quote: string;
  timestamp_s: number | null;
  said_at: string;
  speaker: string | null;
  valid_from: string;
  valid_until: string | null;
  expires_on: string | null;
  supersedes: string | null;
  superseded_by: string | null;
  status: string;
  details: string | null;
}

/** A source as it stands now: version 1 lives in `source`, every later one in `source_version`. */
interface SourceNow {
  version: number;
  kind: string;
  title: string | null;
  sender: string | null;
  excerpt: string | null;
}

interface Segment {
  start_s: number;
  speaker: string | null;
  text: string;
}

/** `people`: {@link peopleOf}, never sent as such: stage c replaces them with the case's pseudonyms (pseudonyms.ts) before anything leaves. */
export type CandidateText = { text: string; sourceId: string | null; dropped: number; people: string[] } | { withheld: "secret" };

/**
 * At most `max` code points, so a surrogate pair is never split; a word the cut halves is dropped whole, so no fragment
 * of a name or a number slips past the pseudonyms and masks that ran on the whole value (P4).
 */
function cut(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const kept = chars.slice(0, max).join("");
  const edge = Math.max(kept.lastIndexOf(" "), kept.lastIndexOf("\n"));
  return edge <= 0 ? "" : kept.slice(0, edge).trimEnd();
}

/** Leaf values of `details`, refs left out: an entity ref is an id, and no id leaves the instance. */
function detailValues(details: string | null): string[] {
  if (details === null) return [];
  const out: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      if (!/^(entity|rule|source)\//.test(value)) out.push(value);
    } else if (typeof value === "number" || typeof value === "boolean") out.push(String(value));
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(JSON.parse(details) as unknown);
  return out;
}

function sourceNow(db: Db, id: string): SourceNow | undefined {
  const first = db.prepare("SELECT kind, title, sender, excerpt FROM source WHERE id = ?").get(id) as Omit<SourceNow, "version"> | undefined;
  if (first === undefined) return undefined;
  const latest = db.prepare("SELECT version, title, sender, excerpt FROM source_version WHERE source_id = ? ORDER BY version DESC LIMIT 1").get(id) as
    | Omit<SourceNow, "kind">
    | undefined;
  return latest === undefined ? { version: 1, ...first } : { ...latest, kind: first.kind };
}

function segmentsNow(db: Db, id: string, version: number): Segment[] {
  return (
    version === 1
      ? db.prepare("SELECT start_s, speaker, text FROM source_segment WHERE source_id = ? ORDER BY n").all(id)
      : db.prepare("SELECT start_s, speaker, text FROM source_version_segment WHERE source_id = ? AND version = ? ORDER BY n").all(id, version)
  ) as Segment[];
}

/** The index of the quote's section: the last one starting at or before its second; -1 when none does. */
function sectionAt(segments: readonly Segment[], second: number): number {
  return segments.reduce((at, s, i) => (s.start_s <= second ? i : at), -1);
}

/**
 * Every person a head's source names, whatever the features (P1): the rule's speaker and, from the source's current
 * version, its sender, its participants with their addresses and every speaker of its sections. Read to fill the case's
 * pseudonym table, never sent as such; an erased source names nobody.
 */
export function peopleOf(db: Db, candidate: Candidate): string[] {
  const row = db.prepare("SELECT source_id, speaker FROM rule_version WHERE rule_id = ? AND version = ?").get(candidate.ruleId, candidate.version) as
    | { source_id: string; speaker: string | null }
    | undefined;
  if (row === undefined) return [];
  if (db.prepare("SELECT 1 FROM redaction WHERE target = ?").get(`source/${row.source_id}`) !== undefined) return [];
  return [...new Set([row.speaker, ...peopleOfSource(db, row.source_id)].filter((n): n is string => n !== null && n.trim() !== ""))];
}

/** The people of a source's current version: sender, participants with their addresses, every speaker; none when it is redacted. */
export function peopleOfSource(db: Db, sourceId: string): string[] {
  if (db.prepare("SELECT 1 FROM redaction WHERE target = ?").get(`source/${sourceId}`) !== undefined) return [];
  const source = sourceNow(db, sourceId);
  if (source === undefined) return [];
  const participants = db.prepare("SELECT name, address FROM source_participant WHERE source_id = ? AND version = ? ORDER BY n").all(sourceId, source.version) as { name: string; address: string | null }[];
  const names = [source.sender, ...participants.map((p) => (p.address === null ? p.name : `${p.name} <${p.address}>`)), ...segmentsNow(db, sourceId, source.version).map((segment) => segment.speaker)];
  return [...new Set(names.filter((n): n is string => n !== null && n.trim() !== ""))];
}

/** Where a window edge falls inside a word, the window begins after it or ends before it: no half word, no half number. */
function wordWindow(text: string, from: number, to: number): string {
  const start = from <= 0 ? 0 : text.slice(from).search(/\s/) + from;
  const end = to >= text.length ? text.length : Math.max(start, text.slice(0, to).search(/\s\S*$/));
  return start < from ? "" : text.slice(start, end).trim();
}

/** A feature's line, and the uncut text its value was taken from: the secret scan reads that (S-B). */
interface Part {
  line: string;
  scan: string;
  /** The line went through the shield already, the whole value before its window was cut (S3). */
  shielded?: boolean;
}

/**
 * The text of one head for the features asked, in their order: the statement, then one `label: value` line per
 * feature with a value. A feature whose value holds a secret is left out and counted; a statement with one withholds
 * the head. `sourceId` names the source the text read, for the targets of D472; null when it read none.
 */
export function candidateText(db: Db, candidate: Candidate, features: readonly CandidateFeature[], shield: (text: string) => string = (text) => text): CandidateText {
  const row = db
    .prepare(
      `SELECT statement, source_id, quote, timestamp_s, said_at, speaker, valid_from, valid_until, expires_on, supersedes, superseded_by, status, details
         FROM rule_version WHERE rule_id = ? AND version = ?`,
    )
    .get(candidate.ruleId, candidate.version) as Row | undefined;
  if (row === undefined) throw new Error(`no version ${String(candidate.version)} of a reranked head`);
  if (findSecrets([row.statement]).length > 0) return { withheld: "secret" };
  const redacted = db.prepare("SELECT 1 FROM redaction WHERE target = ?").get(`source/${row.source_id}`) !== undefined;
  const source = redacted ? undefined : sourceNow(db, row.source_id);
  const segments = (): Segment[] => (source === undefined ? [] : segmentsNow(db, row.source_id, source.version));
  const at = (all: readonly Segment[]): number => (row.timestamp_s === null ? -1 : sectionAt(all, row.timestamp_s));
  /** The quote's section and {@link CONTEXT_NEIGHBOURS} on each side. */
  const around = (): Segment[] => {
    const all = segments();
    const i = at(all);
    return i < 0 ? [] : all.slice(Math.max(0, i - CONTEXT_NEIGHBOURS), i + CONTEXT_NEIGHBOURS + 1);
  };
  const plain = (line: string): Part => ({ line, scan: line });
  const value = (feature: CandidateFeature): Part | null => {
    switch (feature) {
      case "statement":
        return null;
      case "source_type":
        return source === undefined ? null : plain(`source: ${source.kind}`);
      case "date_validity": {
        const parts = [`said ${row.said_at.slice(0, 10)}`, `valid from ${row.valid_from}`];
        if (row.valid_until !== null) parts.push(`valid until ${row.valid_until}`);
        if (row.expires_on !== null) parts.push(`expires ${row.expires_on}`);
        return plain(`date: ${parts.join("; ")}`);
      }
      case "speaker_sender": {
        const all = segments();
        const own = all[at(all)]?.speaker ?? null;
        // as the table stores them: NFC, one space; „Wu  Li“ meets the key „Wu Li“ (review of #594, S2)
        const names = [...new Set([row.speaker, source?.sender ?? null, own].filter((n): n is string => n !== null && n.trim() !== "").map((n) => n.normalize("NFC").replace(/\s+/g, " ").trim()))];
        return names.length === 0 ? null : plain(`people: ${names.join(", ")}`);
      }
      case "subject_title":
        return source?.title === undefined || source.title === null ? null : plain(`title: ${source.title}`);
      case "quote":
        return plain(`quote: ${row.quote}`);
      case "details": {
        const values = detailValues(row.details);
        return values.length === 0 ? null : plain(`details: ${values.join("; ")}`);
      }
      case "context": {
        if (source === undefined) return null;
        const sections = around();
        if (sections.length > 0) {
          const text = sections.map((s) => (s.speaker === null ? s.text : `${s.speaker}: ${s.text}`)).join(" / ");
          return plain(`context: ${text}`);
        }
        if (source.excerpt === null) return null;
        // S3: pseudonyms and masks read the whole mail first, then the window is cut at word edges, so an IBAN, a number
        // or a name across the edge is masked whole and never sent in part
        const mail = shield(source.excerpt);
        const quote = shield(row.quote);
        const quoteAt = mail.indexOf(quote);
        if (quoteAt < 0) return null;
        const window = wordWindow(mail, quoteAt - MAIL_WINDOW_CHARS, quoteAt + quote.length + MAIL_WINDOW_CHARS);
        // the scan reads the whole mail: a secret across the window's edge is never sent in part
        return { line: `context: ${window}`, scan: `context: ${source.excerpt}`, shielded: true };
      }
      case "status":
        return plain(`status: ${row.status}`);
      case "superseded": {
        const parts = [...(row.supersedes === null ? [] : ["supersedes an earlier entry"]), ...(row.superseded_by === null ? [] : ["superseded by a later entry"])];
        return parts.length === 0 ? null : plain(`history: ${parts.join("; ")}`);
      }
    }
  };
  /** What was scanned: the statement and every kept feature in full, as stored. */
  const full = [row.statement];
  // P4: pseudonyms and masks run on the whole value; only then is it cut
  const lines = [shield(row.statement)];
  let dropped = 0;
  let readSource = false;
  for (const feature of features) {
    if (feature === "statement") continue;
    const tied = tiedToSource(feature);
    // an erased source gives no feature its erasure clears or that reads the source itself
    if (redacted && tied) continue;
    const part = value(feature);
    if (part === null) continue;
    // read is read: the source counts for D472 even when its part is dropped, which withdraws more, never less
    if (tied) readSource = true;
    // S-B: the scan reads the whole value and the whole item with it, before any cut; a cut never halves a secret past it
    if (findSecrets([part.scan]).length > 0 || findSecrets([[...full, part.scan].join("\n")]).length > 0) {
      dropped += 1;
      continue;
    }
    full.push(part.scan);
    const label = part.line.slice(0, part.line.indexOf(": ") + 2);
    const rest = part.line.slice(label.length);
    const shown = cut(part.shielded === true ? rest : shield(rest), feature === "context" ? CONTEXT_MAX_CHARS : FEATURE_MAX_CHARS);
    if (shown !== "") lines.push(label + shown);
  }
  const text = cut(lines.join("\n"), ITEM_MAX_CHARS);
  // the cut parts join anew: what is sent is scanned as sent, and a hit there withholds the head
  if (findSecrets([text]).length > 0) return { withheld: "secret" };
  return { text, sourceId: readSource && !redacted ? row.source_id : null, dropped, people: peopleOf(db, candidate) };
}
