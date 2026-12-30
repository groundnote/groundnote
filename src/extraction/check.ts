import { ExtractionResult, HANDLE_MESSAGES } from "../contracts/extraction.js";
import type { NewEntity } from "../contracts/identity.js";
import { DETAIL_ENTITY_FIELDS, ENTRY_REFINE_MESSAGES, EntityRef, NewEntityHandle, type EntryKind, type ExtractedEntry } from "../contracts/kinds.js";
import { normalizeQuote } from "../domain/quote-check.js";
import { DAY_MESSAGE } from "../domain/schemas.js";
import type { NumberedSegment, WindowBounds } from "./segments.js";

/**
 * The checks in code of one window's output (docs/memory.md §2): schema per kind, the quote inside its
 * window and starting in the cited segment, refs and entities only from the pack, trait keys only from
 * the vocabulary. Issues name paths and codes and never repeat text of the output or the source, so a
 * remedy can go back to the runner and an outcome can be stored.
 */

export interface WindowFrame {
  bounds: WindowBounds;
  segments: readonly NumberedSegment[];
  /** Refs of candidates and previous entries, as the pack listed them. */
  refs: readonly string[];
  /** Participant number → its entity, null when unresolved. */
  participants: readonly { n: number; entity: string | null }[];
  traitKeys: readonly string[];
  /** `graph.entity_types`; the remedy names them, since they are configuration, never source text. */
  entityTypes: readonly string[];
  /** `graph.relation_kinds`; a relation of another kind falls away alone (D501). */
  relationKinds: readonly string[];
  kinds: readonly EntryKind[];
}

export interface CheckedEntry {
  entry: ExtractedEntry;
  /** The window the entry came from, so its handles resolve against that window's `new_entities`. */
  window: number;
  /** Relations of this entry that fell away for their kind (D501). */
  relationsDropped: number;
}

export type WindowCheck =
  | { ok: true; entries: CheckedEntry[]; newEntities: readonly NewEntity[] }
  | { ok: false; issues: string[] };

const LINK_FIELDS = ["corroborates", "answers", "motivated_by", "fulfils"] as const;

/** The longest quote `propose` takes (`ProposalRequest`); a longer unframed quote could never be proposed. */
const QUOTE_MAX_CHARS = 2000;

const HIDDEN_MARK = /\[U\+([0-9A-F]{4,6})(?:\u00D7([1-9][0-9]{0,4})( spaced)?)?\]/g;

function charOf(hex: string): string {
  const cp = Number.parseInt(hex, 16);
  return cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
}

/** The text of one mark: a spaced run comes back with one space between its characters. */
function unfolded(hex: string, times: string | undefined, spaced: string | undefined): string {
  const count = times === undefined ? 1 : Number(times);
  return spaced === undefined ? charOf(hex).repeat(count) : Array.from({ length: count }, () => charOf(hex)).join(" ");
}

/** The length the text has once every mark is unfolded, counted without building it. */
function unframedLength(text: string): number {
  let length = text.length;
  for (const m of text.matchAll(HIDDEN_MARK)) {
    const count = Number(m[2] ?? 1);
    length += charOf(m[1] ?? "").length * count + (m[3] === undefined ? 0 : count - 1) - m[0].length;
  }
  return length;
}

/**
 * The framing shows a line break as ` ⏎ `, a hidden character or a frame bracket as `[U+XXXX]` and, in the
 * extraction prompt, a run of n equal hidden characters as `[U+XXXX×n]`, or `[U+XXXX×n spaced]` when
 * whitespace stood between them (`renderForModel`); a model copies them into its quote. This gives the
 * stored text back, a spaced run with one space between its characters, which reads alike since both quote
 * checks collapse whitespace; so the quote that goes to `propose` is the one the writer's quote check finds
 * in the source. Runs that would carry the text beyond `QUOTE_MAX_CHARS` stay as
 * written, so the check refuses the quote instead of building a text a model can blow up with its markers.
 */
export function unframedQuote(text: string): string {
  const lines = text.replaceAll(" \u23CE ", "\n").replaceAll("\u23CE", "\n");
  const unfoldRuns = unframedLength(lines) <= QUOTE_MAX_CHARS;
  return lines.replace(HIDDEN_MARK, (mark, hex: string, times: string | undefined, spaced: string | undefined) => {
    if (times !== undefined && !unfoldRuns) return mark;
    return unfolded(hex, times, spaced);
  });
}

function normalizedQuote(text: string): string {
  return normalizeQuote(unframedQuote(text));
}

/** The text a model answered: JSON, possibly inside one code fence. */
export function parseOutput(output: unknown): unknown {
  if (typeof output !== "string") return output;
  const trimmed = output.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*)\n```$/u.exec(trimmed);
  try {
    return JSON.parse(fenced?.[1] ?? trimmed) as unknown;
  } catch {
    return undefined;
  }
}

/** The mail text (0) or the attachment a segment belongs to; a quote never runs from one into the next (D414). */
const partOf = (segment: NumberedSegment): number => segment.attachment?.n ?? 0;

/** True when the quote is in the window's text from segment `n` on, inside the same part, and begins inside segment `n`. */
export function quoteStartsIn(segments: readonly NumberedSegment[], n: number, quote: string): boolean {
  const needle = normalizedQuote(quote);
  if (needle.length === 0) return false;
  const start = segments.find((s) => s.n === n);
  if (start === undefined) return false;
  const from = segments.filter((s) => s.n >= n && partOf(s) === partOf(start));
  const first = from[0];
  if (first?.n !== n) return false;
  const head = normalizeQuote(first.text);
  const joined = normalizeQuote(from.map((s) => s.text).join(" "));
  const at = joined.indexOf(needle);
  return at >= 0 && at < head.length;
}

function inWindow(segments: readonly NumberedSegment[], quote: string): boolean {
  return normalizeQuote(segments.map((s) => s.text).join(" ")).includes(normalizedQuote(quote));
}

/** Rule ids compare without the version; the pack's versioned ref is what goes on. */
function refIn(frame: WindowFrame, ref: string): string | undefined {
  const id = ref.split("@")[0];
  return frame.refs.find((r) => r.split("@")[0] === id);
}

/** The `new:<n>` handles an entry names in its entity fields. */
export function handlesOf(entry: ExtractedEntry): string[] {
  return entityValues(entry).filter((v) => NewEntityHandle.safeParse(v).success);
}

function entityValues(entry: ExtractedEntry): string[] {
  const details = (entry.details ?? {}) as Record<string, unknown>;
  return DETAIL_ENTITY_FIELDS[entry.kind].flatMap((field) => details[field]).filter((v): v is string => typeof v === "string");
}

function checkEntry(frame: WindowFrame, entry: ExtractedEntry, at: string, issues: string[]): ExtractedEntry {
  if (!frame.kinds.includes(entry.kind)) issues.push(`${at}.kind: kind-not-enabled`);
  if (entry.segment < frame.bounds.first || entry.segment > frame.bounds.last) issues.push(`${at}.segment: segment-outside-window`);
  else if (!quoteStartsIn(frame.segments, entry.segment, entry.quote)) issues.push(`${at}.quote: quote-not-found-in-segment`);
  const known = new Set(frame.participants.map((p) => p.entity).filter((e): e is string => e !== null));
  for (const value of entityValues(entry)) {
    if (EntityRef.safeParse(value).success && !known.has(value)) issues.push(`${at}.details: entity-not-in-pack`);
  }
  const details = (entry.details ?? {}) as Record<string, unknown>;
  const key = details.key;
  if (typeof key === "string" && !frame.traitKeys.includes(key)) issues.push(`${at}.details.key: key-not-in-vocabulary`);
  const rationale = details.rationale_quote;
  if (typeof rationale === "string" && !inWindow(frame.segments, rationale)) issues.push(`${at}.details.rationale_quote: quote-not-found-in-window`);
  const mapped = { ...entry };
  if (entry.supersedes !== null) {
    const ref = refIn(frame, entry.supersedes);
    if (ref === undefined) issues.push(`${at}.supersedes: ref-not-in-pack`);
    mapped.supersedes = ref ?? null;
  }
  for (const field of LINK_FIELDS) {
    mapped[field] = entry[field].map((r, i) => {
      const ref = refIn(frame, r);
      if (ref === undefined) issues.push(`${at}.${field}[${String(i)}]: ref-not-in-pack`);
      return ref ?? r;
    });
  }
  return mapped;
}

/** A path segment of the schema: an index or a field name; anything else could be text of the output. */
const SCHEMA_KEY = /^[a-z][a-z_]{0,39}$/;

/**
 * The fixed messages of the refinements `ExtractionResult` runs, taken from where each refinement
 * lives. A bare `schema-custom` does not say which coupling failed, so the retry repeated the mistake.
 */
export const SCHEMA_REASONS: ReadonlySet<string> = new Set([
  ...Object.values(ENTRY_REFINE_MESSAGES),
  DAY_MESSAGE,
  ...Object.values(HANDLE_MESSAGES),
]);

/**
 * Zod's messages can repeat what the output held (an unknown key, a received value), so an issue is
 * built from the path and the issue code alone; that text is stored and goes back into a prompt. Only
 * a message of `SCHEMA_REASONS` is added, never one from elsewhere.
 */
export function schemaIssue(label: string, issue: { path: readonly PropertyKey[]; code: string; message: string }): string {
  const path = issue.path.map((part) => (typeof part === "number" ? `[${String(part)}]` : typeof part === "string" && SCHEMA_KEY.test(part) ? part : "?"));
  const code = SCHEMA_KEY.test(issue.code) ? issue.code : "invalid";
  const reason = code === "custom" && SCHEMA_REASONS.has(issue.message) ? ` (${issue.message})` : "";
  return `${label}, ${path.join(".").replaceAll(".[", "[") || "(root)"}: schema-${code}${reason}`;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

const hasUnknownKind = (relation: unknown, allowed: readonly string[]): boolean =>
  isObject(relation) && typeof relation.kind === "string" && !allowed.includes(relation.kind);

/**
 * The output without the relations of a kind outside `graph.relation_kinds`, and how many fell away per entry (D501).
 * Before the schema, since that refuses a kind such as "Acme Ltd" by its form and with it every statement of the
 * window. Only the kind decides here: the schema still judges every relation of a known kind, and one without a kind.
 */
function withoutUnknownRelations(value: unknown, allowed: readonly string[]): { value: unknown; dropped: readonly number[] } {
  if (!isObject(value) || !Array.isArray(value.entries)) return { value, dropped: [] };
  const checked = value.entries.map((entry: unknown) => {
    if (!isObject(entry) || !Array.isArray(entry.relations)) return { entry, dropped: 0 };
    const relations = entry.relations.filter((relation: unknown) => !hasUnknownKind(relation, allowed));
    return { entry: { ...entry, relations }, dropped: entry.relations.length - relations.length };
  });
  return { value: { ...value, entries: checked.map((c) => c.entry) }, dropped: checked.map((c) => c.dropped) };
}

export function checkWindow(frame: WindowFrame, output: unknown): WindowCheck {
  const label = `window ${String(frame.bounds.index)}`;
  const answer = parseOutput(output);
  if (answer === undefined) return { ok: false, issues: [`${label}: output-not-json`] };
  const { value, dropped } = withoutUnknownRelations(answer, frame.relationKinds);
  const parsed = ExtractionResult.safeParse(value);
  if (!parsed.success) {
    const issues = [...new Set(parsed.error.issues.slice(0, 20).map((issue) => schemaIssue(label, issue)))];
    return { ok: false, issues: issues.length > 0 ? issues : [`${label}: schema-invalid`] };
  }
  if (parsed.data.nothing_found) return { ok: true, entries: [], newEntities: [] };
  const issues: string[] = [];
  const participants = new Set(frame.participants.map((p) => p.n));
  parsed.data.new_entities.forEach((entity, i) => {
    if (entity.participant !== null && !participants.has(entity.participant)) issues.push(`${label}, new_entities[${String(i)}].participant: participant-not-in-pack`);
    if (!frame.entityTypes.includes(entity.type)) issues.push(`${label}, new_entities[${String(i)}].type: entity-type-unknown, use one of ${frame.entityTypes.join(", ")}`);
  });
  const entries = parsed.data.entries.map((entry, i) => ({ entry: checkEntry(frame, entry, `${label}, entries[${String(i)}]`, issues), window: frame.bounds.index, relationsDropped: dropped[i] ?? 0 }));
  return issues.length > 0 ? { ok: false, issues } : { ok: true, entries, newEntities: parsed.data.new_entities };
}

/**
 * Overlapping windows see the same statement twice: the first per normalized quote and kind stays, with the highest number
 * of relations any copy lost, so a person decides it also where only a later copy named one of an unknown kind (D502).
 */
export function dedupeAcrossWindows(entries: readonly CheckedEntry[]): CheckedEntry[] {
  const kept = new Map<string, CheckedEntry>();
  for (const copy of entries) {
    const key = `${copy.entry.kind}\n${normalizedQuote(copy.entry.quote)}`;
    const first = kept.get(key);
    if (first === undefined) kept.set(key, copy);
    else if (copy.relationsDropped > first.relationsDropped) kept.set(key, { ...first, relationsDropped: copy.relationsDropped });
  }
  return [...kept.values()];
}

/** The remedy for the one more attempt: the issues, capped to what the result shape allows. */
export function remedyOf(issues: readonly string[]): string {
  return issues.join("\n").slice(0, 4000);
}
