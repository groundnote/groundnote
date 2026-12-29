import { z } from "zod";
import { DETAILS, type EntryKind } from "../contracts/kinds.js";
import type { Db } from "../db/connection.js";
import { jamieWindows, labelAtQuote, quoteFromAttachment, quoteStarts, type SpokenSegment } from "../domain/quote-check.js";
import type { ScanText } from "../domain/kinds/proposal-texts.js";
import { readingTexts, readStoredReading } from "../domain/kinds/reading.js";
import type { StoredRow } from "../domain/kinds/stored-request.js";
import { unknownRelationKind } from "../domain/relation-kinds.js";
import { Day, Relation } from "../domain/schemas.js";
import { isMediated } from "../domain/source-origin.js";
import { dayBoundsInZone, dayInZone, isCalendarDay } from "../domain/time.js";
import { parseEntityRef } from "../graph/ids.js";
import { uniqueKey } from "../graph/normalize.js";
import { charCount } from "../search/terms.js";
import { admissible, entityNames, type EntityNames } from "./entity-names.js";
import { fromAddress } from "./grounds.js";

/*
 * What a yes confirms besides the statement (architecture.md §17.6a): it confirms the whole version, so a front end shows
 * these fields too, or the approval page decides. What is unremarkable is left out here, because only the server knows the
 * zone, the source and the entities; a front end shows all it gets and works out nothing.
 */

const Label = z.string().min(1).max(200);
const HEAD = {
  /** Whom or what the entry stands with, without the names its statement holds already. */
  about: z.array(Label).max(5),
  /** `null`: nobody named, or the source's sender. */
  speaker: Label.nullable(),
  /** `null`: the day it was said, or the day of the event. */
  valid_from: Day.nullable(),
  expires_on: Day.nullable(),
};
export const Confirms = z.discriminatedUnion("kind", [
  z.object({ ...HEAD, kind: z.enum(["rule", "note", "fact", "trait"]) }).strict(),
  z.object({ ...HEAD, kind: z.literal("commitment"), debtor: Label, creditor: Label.nullable(), due: z.union([Day, z.literal("none")]), due_basis: z.enum(["stated", "derived"]) }).strict(),
  z.object({ ...HEAD, kind: z.literal("question"), asked_by: Label.nullable(), asked_of: Label.nullable() }).strict(),
  z.object({ ...HEAD, kind: z.literal("event"), occurred: z.string(), precision: z.enum(["instant", "day", "month"]), participants: z.array(Label).max(5) }).strict(),
]);
export type Confirms = z.infer<typeof Confirms>;

type DetailsOf<K extends EntryKind> = z.infer<(typeof DETAILS)[K]>;
/** The shown name of an entity ref; undefined where none may be shown, which `Confirms` then refuses. */
type LabelOf = (ref: string) => string | undefined;

interface Told {
  /** What is left of the details once every field is told or left out on purpose: a new field does not compile. */
  rest: Readonly<Record<string, never>>;
  /** Fields left out on purpose. */
  leftOut?: readonly unknown[];
  /** Entity refs for `about`. */
  about?: readonly string[];
  /** The calendar day an event happened, when it names one. */
  day?: string | null;
  /** The fields of this kind alone. */
  own?: Readonly<Record<string, unknown>>;
}
type Teller = (details: unknown, label: LabelOf, zone: string) => Told | null;
/** `null` in place of a teller, or as its answer: only the approval page can show it. */
export type KindTable = Readonly<Record<EntryKind, Teller | null>>;

function told<K extends EntryKind>(kind: K, teller: (details: DetailsOf<K>, label: LabelOf, zone: string) => Told | null): Teller {
  return (stored, label, zone) => {
    const details = DETAILS[kind].safeParse(stored);
    return details.success ? teller(details.data as DetailsOf<K>, label, zone) : null;
  };
}

/** Every kind is listed, so a new one does not compile until someone has decided what a yes to it confirms. */
export const TELL: KindTable = {
  rule: told("rule", () => ({ rest: {} })),
  note: told("note", () => ({ rest: {} })),
  // `key` is a machine's name for the fact and steers the contradiction check; nobody can judge it from a front end.
  fact: told("fact", ({ subject, key, value, ...rest }) => (key === null && value === null ? { rest, about: [subject] } : null)),
  // No answer to a reader holds `self_stated`.
  trait: told("trait", ({ person, key, value, self_stated, ...rest }) => (key === null && value === null ? { rest, leftOut: [self_stated], about: [person] } : null)),
  // Its own rationale, a second quote, alternatives, those who decided: a second page of text.
  resolution: null,
  commitment: told("commitment", ({ debtor, creditor, due, due_basis, state, handoff, ...rest }, label) =>
    state === "open" && handoff === null ? { rest, own: { debtor: label(debtor), creditor: creditor === null ? null : label(creditor), due, due_basis } } : null,
  ),
  question: told("question", ({ asked_by, asked_of, state, answered_by, ...rest }, label) =>
    state === "open" && answered_by === null ? { rest, own: { asked_by: asked_by === null ? null : label(asked_by), asked_of: asked_of === null ? null : label(asked_of) } } : null,
  ),
  event: told("event", ({ occurred, precision, participants, ...rest }, label, zone) => {
    const day = precision === "month" ? null : precision === "day" ? occurred : dayInZone(new Date(occurred), zone);
    return { rest, day, own: { occurred, precision, participants: [...new Set(participants.map(label))] } };
  }),
};

interface VersionRow extends StoredRow {
  valid_until: string | null;
  source_kind: string;
  /** The current version of the source, whose speakers a front end sees. */
  source_version: number;
  sender: string | null;
  feeder: string;
}

const WORDS_OF = /\S+/gu;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/**
 * Whether the name stands in the text as whole words, both read as the graph compares names. What touches it without a
 * space must hold no letter or digit, so neither `Nordwind` nor `Nord-Süd` nor `nord.example` names `Nord`.
 */
export function standsIn(statement: string, name: string): boolean {
  const text = uniqueKey(statement);
  const wanted = uniqueKey(name);
  // An empty needle is found at every place, the end included, again and again.
  if (wanted === "") return false;
  const words = [...text.matchAll(WORDS_OF)].map((word) => ({ from: word.index, to: word.index + word[0].length }));
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + 1)) {
    const end = at + wanted.length;
    const from = words.findLast((word) => word.from <= at)?.from ?? at;
    const to = words.find((word) => word.to >= end)?.to ?? end;
    if (!LETTER_OR_DIGIT.test(text.slice(from, at)) && !LETTER_OR_DIGIT.test(text.slice(end, to))) return true;
  }
  return false;
}

/** Below this a name in the statement may as well be a word of it. */
const MIN_NAME_CHARS = 3;

/** `about`: the entities and the free relations, without doubles and without those the statement names beyond doubt. */
function aboutOf(row: VersionRow, stored: readonly Relation[], refs: readonly string[], names: EntityNames): (string | undefined)[] {
  const said = (name: string): boolean => charCount(name) >= MIN_NAME_CHARS && standsIn(row.statement, name);
  const ofEntity = (ref: string): (string | undefined)[] => {
    const entity = names.of(ref);
    return entity?.shared === false && said(entity.name) ? [] : [entity?.label];
  };
  const ofName = (name: string): (string | undefined)[] => {
    if (!admissible([name])) return [undefined];
    return names.bearing(name) <= 1 && said(name) ? [] : [name];
  };
  const relations = stored.flatMap(({ name, ref }) => {
    if (ref === null) return ofName(name);
    // A reader gets the ref: a number of the asker's, an IBAN, or an entity spelt so that nothing resolves it.
    if (parseEntityRef(ref) === null) return [undefined];
    // A reader gets the relation's own name beside the ref, so one that is not the entity's is shown as well.
    const same = uniqueKey(names.of(ref)?.name ?? "") === uniqueKey(name);
    return same ? ofEntity(ref) : [...ofEntity(ref), ...ofName(name)];
  });
  return [...new Set([...refs.flatMap(ofEntity), ...relations])];
}

const DISPLAY_NAME = /^\s*"?([^"<]*?)"?\s*<[^<>]*>\s*$/u;

/** The sender as written, its display name and its address. */
function sentBy(sender: string | null, speaker: string): boolean {
  if (sender === null) return false;
  const known = [sender, DISPLAY_NAME.exec(sender)?.[1], fromAddress(sender)];
  return known.some((name) => typeof name === "string" && name.trim().toLowerCase() === speaker.trim().toLowerCase());
}

const SPEAKER_CHARS = 200;

export type ConfirmsReader = (ruleId: string, version: number) => Confirms | null;

/**
 * Whether the policy's payment check finds something in the unseen texts, beside the ones a person sees; handed in, since this
 * layer reads no policy.
 */
export type PaymentCheck = (unseen: readonly ScanText[], seen: readonly string[]) => boolean;

/** What the rule goes by besides the store. */
export interface ConfirmsRules {
  zone: string;
  /** `graph.relation_kinds`; a stored statement may have been filed under another list. */
  relationKinds: readonly string[];
  namesPayment: PaymentCheck;
}

/** The texts a reader or the search gets and a front end does not (`VERSION_FATES`), also of reading fields only partly there. */
function unseenTexts(row: Pick<StoredRow, "keywords" | "reading">): ScanText[] {
  const keywords = (JSON.parse(row.keywords) as string[]).map((text) => ({ field: "keywords", text }));
  return [...keywords, ...readingTexts(readStoredReading(row.reading))];
}

/**
 * Reads what a yes to one version confirms; `null` where a front end cannot show all of it. One reader serves a list: it
 * holds the scope's entity names and the segments of each version of a source it met. Fail closed: what `Confirms` does not admit (a
 * name nobody may see, a sixth one, one that is too long) is not shown shortened, it goes to the page.
 */
export function confirmsReader(db: Db, { zone, relationKinds, namesPayment }: ConfirmsRules): ConfirmsReader {
  const names = entityNames(db);
  const label: LabelOf = (ref) => names.of(ref)?.label;
  const segments = segmentReader(db);

  /** The speaker to show; undefined where the source names another one at the quote. */
  const speakerOf = (row: VersionRow): string | null | undefined => {
    if (row.speaker === null) return null;
    const stored = segments(row.source_id, row.source_version);
    if (stored.length > 0) {
      const window = row.source_kind === "jamie" ? (jamieWindows(stored)(row.timestamp_s ?? 0)?.core ?? []) : stored;
      if (labelAtQuote(window, row.quote)?.label?.slice(0, SPEAKER_CHARS) !== row.speaker) return undefined;
    }
    return sentBy(row.sender, row.speaker) ? null : row.speaker;
  };

  return (ruleId, version) => {
    const row = db
      .prepare(
        `SELECT v.*, s.kind AS source_kind, s.version AS source_version, s.sender, s.feeder
           FROM rule_version v JOIN current_source s ON s.id = v.source_id WHERE v.rule_id = ? AND v.version = ?`,
      )
      .get(ruleId, version) as VersionRow | undefined;
    if (row?.valid_until !== null) return null;
    // The caller of a mediated source stated its sender, date and speakers; nothing here could tell them from fetched ones.
    if (isMediated({ kind: row.source_kind, feeder: row.feeder }) || !isLinkOfSource(db, row)) return null;
    if (!isDayOfSource(db, row, segments, zone)) return null;
    // A document is not the word of who forwarded it, and a front end names only the sender of the mail.
    if (row.source_kind === "mail" && quoteFromAttachment(db, row.source_id, row.quote)) return null;
    const relations = z.array(Relation).parse(JSON.parse(row.relations));
    // A reader gets the kind, and no front end shows it.
    if (unknownRelationKind(relations, relationKinds) !== undefined) return null;
    if (namesPayment(unseenTexts(row), [row.statement, row.quote])) return null;
    const kind = TELL[row.kind]?.(row.details === null ? null : JSON.parse(row.details), label, zone) ?? null;
    if (kind === null) return null;
    const usual = row.valid_from === dayInZone(new Date(row.said_at), zone) || row.valid_from === kind.day;
    const confirms = Confirms.safeParse({
      ...kind.own,
      kind: row.kind,
      about: aboutOf(row, relations, kind.about ?? [], names),
      speaker: speakerOf(row),
      valid_from: usual ? null : row.valid_from,
      expires_on: row.expires_on,
    });
    return confirms.success ? confirms.data : null;
  };
}

/** A link a reader gets beside the statement must lead where the source led in one of its versions. */
function isLinkOfSource(db: Db, row: Pick<VersionRow, "source_id" | "source_link">): boolean {
  if (row.source_link === null) return true;
  return (
    db
      .prepare("SELECT 1 FROM source WHERE id = @id AND link = @link UNION ALL SELECT 1 FROM source_version WHERE source_id = @id AND link = @link LIMIT 1")
      .get({ id: row.source_id, link: row.source_link }) !== undefined
  );
}

/** The day an instant falls on, as milliseconds; null at either end of the calendar, where it has no four digits or no next day. */
function dayAround(instant: string, zone: string): { start: number; end: number } | null {
  const day = dayInZone(new Date(instant), zone);
  if (!isCalendarDay(day) || day === "9999-12-31") return null;
  const { start, end } = dayBoundsInZone(day, zone);
  return { start: start.getTime(), end: end.getTime() };
}

/** The seconds after the date of the source at which the statement was made, one for each place it may stand. */
function secondsOf(row: VersionRow, segments: readonly SpokenSegment[]): number[] {
  if (row.timestamp_s !== null) return [row.timestamp_s];
  if (segments.every((s) => s.start_s === 0)) return [0];
  const starts = quoteStarts(segments, row.quote);
  return [...new Set(segments.filter((s) => starts.has(s.n)).map((s) => s.start_s))];
}

/**
 * The version of the source the statement was filed from (`recordProposedCheck`), with its date. A statement without that
 * record is older than scope 0008, which brought it together with every later version of a source: it is from the first.
 */
function filedFrom(db: Db, row: VersionRow): { version: number; occurred_at: string } {
  const version = (db.prepare("SELECT source_version FROM rule_source_check WHERE rule_id = ? AND outcome = 'proposed'").pluck().get(row.rule_id) as number | undefined) ?? 1;
  const date = version === 1 ? db.prepare("SELECT occurred_at FROM source WHERE id = ?").pluck().get(row.source_id) : db.prepare("SELECT occurred_at FROM source_version WHERE source_id = ? AND version = ?").pluck().get(row.source_id, version);
  return { version, occurred_at: date as string };
}

/**
 * Whether `said_at` falls on the day of the place quoted: else an old mail would come back as said today. Date and place
 * are those of the version the statement was filed from, never the date of one with the place of another, and one version
 * is read however many the source has. A meeting's place is the second the version names, which the quote check bound to
 * the quote; in a chat the quote may stand twice, so each of its places counts. A `manual` source has no date of its own.
 * Compared as milliseconds, which hold seconds no date can.
 */
function isDayOfSource(db: Db, row: VersionRow, segments: SegmentReader, zone: string): boolean {
  if (row.source_kind === "manual") return true;
  const day = dayAround(row.said_at, zone);
  if (day === null) return false;
  const from = filedFrom(db, row);
  const date = Date.parse(from.occurred_at);
  const seconds = secondsOf(row, row.timestamp_s === null ? segments(row.source_id, from.version) : []);
  return seconds.some((s) => date + s * 1000 >= day.start && date + s * 1000 < day.end);
}

/** The segments of one version of a source, in `n` order; version 1 stays in `source_segment`. */
type SegmentReader = (sourceId: string, version: number) => readonly SpokenSegment[];

function segmentReader(db: Db): SegmentReader {
  const known = new Map<string, readonly SpokenSegment[]>();
  const read = (sourceId: string, version: number): SpokenSegment[] =>
    (version === 1
      ? db.prepare("SELECT n, start_s, speaker, text FROM source_segment WHERE source_id = ? ORDER BY n").all(sourceId)
      : db.prepare("SELECT n, start_s, speaker, text FROM source_version_segment WHERE source_id = ? AND version = ? ORDER BY n").all(sourceId, version)) as SpokenSegment[];
  return (sourceId, version) => {
    const key = `${String(version)} ${sourceId}`;
    const segments = known.get(key) ?? read(sourceId, version);
    known.set(key, segments);
    return segments;
  };
}
