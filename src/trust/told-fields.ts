import type { z } from "zod";
import type { DETAILS, EntryKind, StoredReading } from "../contracts/kinds.js";
import type { Relation } from "../domain/schemas.js";
import type { VersionSegment } from "../domain/source-read.js";
import type { StoredRow } from "../domain/kinds/stored-request.js";

/*
 * Every field a yes in a front end touches, once, with what becomes of it there (architecture.md §17.6a). A yes confirms the
 * whole version, and a reader then gets its fields beside the word "confirmed": a field missing here was twice a field
 * nobody saw. The keys come from the types, so a new field of a kind or a relation does not compile without an entry;
 * test/trust/told-fields.test.ts holds the columns against the database and each entry against what the rule does.
 */

/**
 * `shown`: the front end gets it, or it is left out as unremarkable by a rule `why` names. `page`: set, or set otherwise
 * than `why` says, only the approval page decides. `unseen`: not shown on purpose, and answered all the same.
 */
export type Fate = "shown" | "page" | "unseen";
export interface Told {
  fate: Fate;
  why: string;
  /** What sends a shown or unseen field to the approval page after all. */
  page?: string;
}
type Fates<K extends PropertyKey> = Readonly<Record<K, Told>>;

/** Columns no proposal carries: what decides and what a decision writes. */
type LedgerColumn = "valid_until" | "superseded_by" | "reason" | "changed_by" | "changed_at";

/** `rule_version`. */
export const VERSION_FATES: Fates<keyof StoredRow | LedgerColumn> = {
  rule_id: { fate: "shown", why: "in `ref`" },
  version: { fate: "shown", why: "in `ref`; another one is refused as outdated" },
  kind: { fate: "shown", why: "always", page: "`resolution`" },
  statement: { fate: "shown", why: "always" },
  source_id: { fate: "unseen", why: "an id; the source is told by kind, title, sender and link" },
  quote: { fate: "shown", why: "always; `quote_doubted` marks one the judge did not find to bear the statement", page: "it stands only in an attachment, whose author no front end names" },
  timestamp_s: { fate: "unseen", why: "the quote check bound it to within two minutes of the quote" },
  source_link: { fate: "page", why: "a link no version of the source had; one it had is told as the source's own" },
  said_at: { fate: "shown", why: "always", page: "another day than the place quoted, or than the source where it has no segments" },
  speaker: { fate: "shown", why: "unless it is the sender", page: "another one than the source names at the quote; with one or without, where the quote stands only in an attachment" },
  relations: { fate: "shown", why: "by RELATION_FATES", page: "by RELATION_FATES" },
  keywords: { fate: "unseen", why: "a reader gets them (`read_rule`), as words to find it by", page: "one of them holds payment data: an account, or an amount from the threshold on" },
  valid_from: { fate: "shown", why: "unless it is the day it was said or happened" },
  valid_until: { fate: "page", why: "an end; the database allows one only on a statement no longer open" },
  expires_on: { fate: "shown", why: "when set" },
  supersedes: { fate: "page", why: "a yes would end the other statement unseen (`answerabilityOf`)" },
  superseded_by: { fate: "page", why: "set only on a statement no longer open, which no ask on the list has" },
  status: { fate: "unseen", why: "a yes means the same for a proposal and for an adopted statement" },
  details: { fate: "shown", why: "by DETAIL_FATES", page: "by DETAIL_FATES" },
  reading: { fate: "unseen", why: "by READING_FATES", page: "by READING_FATES" },
  reason: { fate: "unseen", why: "why this version was written, by code; the answer writes its own" },
  changed_by: { fate: "unseen", why: "the grant that filed it; the answer names the person" },
  changed_at: { fate: "unseen", why: "when it was filed; `asked_at` and `said_at` are shown" },
};

/** One entry of `relations`. */
export const RELATION_FATES: Fates<keyof Relation> = {
  kind: { fate: "page", why: "one outside `graph.relation_kinds`: a reader gets it, nothing holds what the extraction files against the list, and an account fits into it; one of the list is not shown" },
  name: { fate: "shown", why: "in `about`, unless the statement names it beyond doubt", page: "a name nobody may be shown" },
  ref: { fate: "shown", why: "an entity by its name of today", page: "anything but the ref of an entity, in a version it has: a reader gets it, and it may be a customer or account number" },
};

const SEARCHED = "search alone reads it, no answer to a reader holds it";
const PAYS = "it holds payment data: an account, or an amount from the threshold on";
const WRITTEN_BY: Told = { fate: "unseen", why: "who wrote the field; no answer to a reader holds it" };

/** `reading`, per field. */
export const READING_FATES: { readonly [K in keyof StoredReading]: Fates<keyof NonNullable<StoredReading[K]>> } = {
  context: { value: { fate: "unseen", why: SEARCHED, page: PAYS }, origin: WRITTEN_BY },
  questions: { value: { fate: "unseen", why: "by QUESTION_FATES", page: "by QUESTION_FATES" }, origin: WRITTEN_BY },
  applies_when: { value: { fate: "unseen", why: SEARCHED, page: PAYS }, origin: WRITTEN_BY },
};

/** One entry of `reading.questions`. */
export const QUESTION_FATES: Fates<keyof NonNullable<StoredReading["questions"]>["value"][number]> = {
  lang: { fate: "unseen", why: "one of two languages" },
  text: { fate: "unseen", why: SEARCHED, page: PAYS },
};

const LABEL = "always, by the entity's name of today";
const KEYED = "a machine's name for the entry that steers the contradiction check";
const RESOLUTION: Told = { fate: "page", why: "a resolution is a second page of text" };

/** `details`, per kind. */
export const DETAIL_FATES: { readonly [K in EntryKind]: Fates<keyof NonNullable<z.infer<(typeof DETAILS)[K]>>> } = {
  rule: {},
  note: {},
  fact: {
    subject: { fate: "shown", why: "in `about`, unless the statement names it beyond doubt" },
    key: { fate: "page", why: KEYED },
    value: { fate: "page", why: KEYED },
  },
  trait: {
    person: { fate: "shown", why: "in `about`, unless the statement names them beyond doubt" },
    key: { fate: "page", why: KEYED },
    value: { fate: "page", why: KEYED },
    self_stated: { fate: "unseen", why: "no answer to a reader holds it" },
  },
  resolution: { subjects: RESOLUTION, decided_by: RESOLUTION, rationale_state: RESOLUTION, rationale: RESOLUTION, rationale_quote: RESOLUTION, alternatives: RESOLUTION },
  commitment: {
    debtor: { fate: "shown", why: LABEL },
    creditor: { fate: "shown", why: LABEL },
    due: { fate: "shown", why: "always, also that there is none" },
    due_basis: { fate: "shown", why: "always" },
    state: { fate: "page", why: "anything but `open`" },
    handoff: { fate: "page", why: "handed off already" },
  },
  question: {
    asked_by: { fate: "shown", why: LABEL },
    asked_of: { fate: "shown", why: LABEL },
    state: { fate: "page", why: "anything but `open`" },
    answered_by: { fate: "page", why: "answered already" },
  },
  event: {
    occurred: { fate: "shown", why: "always" },
    precision: { fate: "shown", why: "always" },
    participants: { fate: "shown", why: "always, by their entities' names of today", page: "more than five" },
  },
};

type SourceColumn = "id" | "version" | "kind" | "title" | "occurred_at" | "sender" | "thread" | "link" | "excerpt" | "fulltext_sha256" | "fetched_at" | "feeder";

/** `current_source`: what a reader gets of the source beside the statement. A yes does not change it. */
export const SOURCE_FATES: Fates<SourceColumn> = {
  id: { fate: "unseen", why: "an id" },
  version: { fate: "unseen", why: "the list shows the current one" },
  kind: { fate: "shown", why: "always" },
  title: { fate: "shown", why: "always" },
  occurred_at: { fate: "page", why: "another day than `said_at`, which is shown" },
  sender: { fate: "shown", why: "always" },
  thread: { fate: "unseen", why: "which mails belong together; set by the feeder, not by the statement" },
  link: { fate: "shown", why: "always" },
  excerpt: { fate: "unseen", why: "the text the quote was checked against; the link leads to it" },
  fulltext_sha256: { fate: "unseen", why: "a checksum" },
  fetched_at: { fate: "unseen", why: "when the text was fetched" },
  feeder: { fate: "page", why: "a source whose text its caller sent (`isMediated`)" },
};

/** `current_source_segment`, the place quoted. */
export const SEGMENT_FATES: Fates<keyof VersionSegment | "source_id"> = {
  source_id: { fate: "unseen", why: "an id" },
  n: { fate: "unseen", why: "a number" },
  start_s: { fate: "page", why: "the place quoted lies on another day than `said_at`" },
  speaker: { fate: "page", why: "another one than the statement's" },
  text: { fate: "unseen", why: "the text the quote was checked against" },
  heading_path: { fate: "unseen", why: "the heading above the quote; no answer about a statement holds it" },
};

type AttachmentColumn = "source_id" | "n" | "filename" | "media_type" | "size" | "external" | "text" | "text_origin";

/** `current_source_attachment`: what a reader gets of the source's files. A yes does not change it. */
export const ATTACHMENT_FATES: Fates<AttachmentColumn> = {
  source_id: { fate: "unseen", why: "an id" },
  n: { fate: "unseen", why: "a number" },
  filename: { fate: "unseen", why: "a reader gets it as the source's, not as the statement's; the link leads to it" },
  media_type: { fate: "unseen", why: "what kind of file it is" },
  size: { fate: "unseen", why: "a number of bytes" },
  external: { fate: "unseen", why: "the id the file has where it came from" },
  text: { fate: "page", why: "the quote stands in it and not in the mail" },
  text_origin: { fate: "unseen", why: "how the text was read from the file" },
};

type ParticipantColumn = "source_id" | "version" | "n" | "name" | "address";

/** `source_participant`: who took part, as the feeder delivered it. A yes does not change it. */
export const PARTICIPANT_FATES: Fates<ParticipantColumn> = {
  source_id: { fate: "unseen", why: "an id" },
  version: { fate: "unseen", why: "the version of the source" },
  n: { fate: "unseen", why: "a number" },
  name: { fate: "unseen", why: "no answer about a statement holds it; who said the quote is the speaker" },
  address: { fate: "unseen", why: "no answer about a statement holds it" },
};
