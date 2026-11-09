import { z } from "zod";
import { ENTRY_KINDS } from "../config/memory/kinds.js";
import { Day, EntryKind, Instant, Keywords, Relation, RuleRef } from "../domain/schemas.js";

/**
 * The entry kinds and their fields (docs/memory.md §3). Three shapes of `details` exist per kind:
 * stored (`DETAILS`), proposed (`PROPOSED_DETAILS`, without the fields a proposer does not own) and
 * extracted (`EXTRACTED_DETAILS`, like proposed, and an entity may be a `new:<n>` handle).
 */

export { ENTRY_KINDS, EntryKind };

/** A versionless entity ref: an entry points at the entity, not at one of its versions (D272). */
export const EntityRef = z.string().regex(/^entity\/[a-z][a-z0-9-]{1,39}-e\d{4,}$/);
export type EntityRef = z.infer<typeof EntityRef>;
/** A rule ref with or without `@n`; the `@0` the repository's ref never had stays refused (D272). */
export const EntryRef = RuleRef;
export type EntryRef = z.infer<typeof EntryRef>;
export const TraitKey = z.string().regex(/^[a-z][a-z0-9_.]{1,63}$/);
/** A new entity of one extraction result, named by `ExtractionResult.new_entities[].handle`. */
export const NewEntityHandle = z.string().regex(/^new:[1-9]\d{0,2}$/);
/** Anything the extractor may put where a stored entry holds an `EntityRef`. */
export const EntityHandle = z.union([EntityRef, NewEntityHandle]);
export type EntityHandle = z.infer<typeof EntityHandle>;

/** Mandatory exceptions of this phase (docs/memory.md §11, D271); `special-category` is not one of them. */
export const MEMORY_EXCEPTIONS = ["volume", "quality-gate", "quote-support"] as const;
export type MemoryException = (typeof MEMORY_EXCEPTIONS)[number];

type Who = z.ZodType<string>;

/**
 * The fixed messages of the refinements an extracted entry runs; the extractor names them in a retry
 * (src/extraction/check.ts), so each one stays a constant here.
 */
export const ENTRY_REFINE_MESSAGES = {
  keyValue: "key and value are set together",
  rationale: "rationale is set exactly when rationale_state is stated",
  rationaleQuote: "rationale_quote is set exactly when rationale_state is stated",
  dueBasis: "no due date can be derived",
  occurred: "occurred does not fit precision",
  questions: "questions need de and en",
  motivatedBy: "only a resolution has motivated_by",
  appliesWhen: "a rule or note states when it applies",
} as const;

function bothOrNeither(d: { key: string | null; value: string | null }): boolean {
  return (d.key === null) === (d.value === null);
}
const BOTH_OR_NEITHER = { message: ENTRY_REFINE_MESSAGES.keyValue, path: ["value"] };

const factDetails = <W extends Who>(who: W) =>
  z
    .object({
      subject: who,
      /** For example `headcount`; without a key no contradiction check. */
      key: TraitKey.nullable(),
      value: z.string().min(1).max(500).nullable(),
    })
    .strict()
    .refine(bothOrNeither, BOTH_OR_NEITHER);

const resolutionDetails = <W extends Who>(who: W) =>
  z
    .object({
      subjects: z.array(who).min(1).max(10),
      decided_by: z.array(who).min(1).max(10),
      /** Never invented: without a stated rationale the entry says `not-stated`. */
      rationale_state: z.enum(["stated", "not-stated"]),
      rationale: z.string().min(10).max(1000).nullable(),
      /** Verbatim, checked like the quote of the entry. */
      rationale_quote: z.string().min(20).max(2000).nullable(),
      alternatives: z.array(z.string().min(3).max(200)).max(5),
    })
    .strict()
    .refine((d) => (d.rationale_state === "stated") === (d.rationale !== null), {
      message: ENTRY_REFINE_MESSAGES.rationale,
      path: ["rationale"],
    })
    .refine((d) => (d.rationale_state === "stated") === (d.rationale_quote !== null), {
      message: ENTRY_REFINE_MESSAGES.rationaleQuote,
      path: ["rationale_quote"],
    });

const DueDay = z.union([Day, z.literal("none")]);
const commitmentShape = <W extends Who>(who: W) => ({
  debtor: who,
  creditor: who.nullable(),
  /** `none`: the source named no due date. */
  due: DueDay,
  /** "By Friday" gives `derived`, shown as such. */
  due_basis: z.enum(["stated", "derived"]),
});
function dueBasisFits(d: { due: string; due_basis: string }): boolean {
  return d.due !== "none" || d.due_basis === "stated";
}
const DUE_BASIS_MESSAGE = { message: ENTRY_REFINE_MESSAGES.dueBasis, path: ["due_basis"] };
/** Who the task went to; the ref is the foreign key of the task. */
export const HandoffMark = z.object({ system: z.string().min(1).max(32), ref: z.string().min(1).max(200) }).strict();

const CommitmentDetails = z
  .object({
    ...commitmentShape(EntityRef),
    /** Owner: the decision path only. A handed-off commitment stays `open` with `handoff` set (D298). */
    state: z.enum(["open", "done", "dropped"]),
    /** Owner: the handoff path only. */
    handoff: HandoffMark.nullable(),
  })
  .strict()
  .refine(dueBasisFits, DUE_BASIS_MESSAGE);
const proposedCommitment = <W extends Who>(who: W) => z.object(commitmentShape(who)).strict().refine(dueBasisFits, DUE_BASIS_MESSAGE);

const questionShape = <W extends Who>(who: W) => ({ asked_by: who.nullable(), asked_of: who.nullable() });
const QuestionDetails = z
  .object({
    ...questionShape(EntityRef),
    /** Owner: the decision path only. */
    state: z.enum(["open", "answered", "dropped"]),
    answered_by: EntryRef.nullable(),
  })
  .strict()
  .refine((d) => (d.state === "answered") === (d.answered_by !== null), {
    message: "answered_by is set exactly when state is answered",
    path: ["answered_by"],
  });
const proposedQuestion = <W extends Who>(who: W) => z.object(questionShape(who)).strict();

const traitDetails = <W extends Who>(who: W) =>
  z
    .object({
      /** Only entities of type `person`; the schema cannot see the type, the writer checks it. */
      person: who,
      /** For example `contact.preferred_channel`. */
      key: TraitKey.nullable(),
      value: z.string().min(1).max(300).nullable(),
      /** Did the person say it themselves. */
      self_stated: z.boolean(),
    })
    .strict()
    .refine(bothOrNeither, BOTH_OR_NEITHER);

const Month = z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/);
/** What a date of each precision looks like; also the `at` of a timeline item. */
export const AT_PRECISION: Readonly<Record<"instant" | "day" | "month", z.ZodType<string>>> = { instant: Instant, day: Day, month: Month };
const eventDetails = <W extends Who>(who: W) =>
  z
    .object({
      occurred: z.string(),
      precision: z.enum(["instant", "day", "month"]),
      participants: z.array(who).max(20),
    })
    .strict()
    .refine((d) => AT_PRECISION[d.precision].safeParse(d.occurred).success, {
      message: ENTRY_REFINE_MESSAGES.occurred,
      path: ["occurred"],
    });

/** `details` of a stored version; null for the two kinds without any. */
export const DETAILS = {
  rule: z.null(),
  note: z.null(),
  fact: factDetails(EntityRef),
  resolution: resolutionDetails(EntityRef),
  commitment: CommitmentDetails,
  question: QuestionDetails,
  trait: traitDetails(EntityRef),
  event: eventDetails(EntityRef),
} as const satisfies Readonly<Record<EntryKind, z.ZodType>>;

/** `details` of a proposal; a commitment starts as `open`, a question as `open`, set by the writer. */
export const PROPOSED_DETAILS = {
  rule: z.null(),
  note: z.null(),
  fact: factDetails(EntityRef),
  resolution: resolutionDetails(EntityRef),
  commitment: proposedCommitment(EntityRef),
  question: proposedQuestion(EntityRef),
  trait: traitDetails(EntityRef),
  event: eventDetails(EntityRef),
} as const satisfies Readonly<Record<EntryKind, z.ZodType>>;

/** `details` a model may return: as proposed, and an entity may be a handle of `new_entities`. */
export const EXTRACTED_DETAILS = {
  rule: z.null(),
  note: z.null(),
  fact: factDetails(EntityHandle),
  resolution: resolutionDetails(EntityHandle),
  commitment: proposedCommitment(EntityHandle),
  question: proposedQuestion(EntityHandle),
  trait: traitDetails(EntityHandle),
  event: eventDetails(EntityHandle),
} as const satisfies Readonly<Record<EntryKind, z.ZodType>>;

export type FactDetails = z.infer<typeof DETAILS.fact>;
export type ResolutionDetails = z.infer<typeof DETAILS.resolution>;
export type CommitmentDetails = z.infer<typeof DETAILS.commitment>;
export type QuestionDetails = z.infer<typeof DETAILS.question>;
export type TraitDetails = z.infer<typeof DETAILS.trait>;
export type EventDetails = z.infer<typeof DETAILS.event>;

/** Fields a `CHECK` on `rule_version.details` must require, per kind (docs/memory.md §3). */
export const REQUIRED_DETAILS: Readonly<Record<EntryKind, readonly string[]>> = {
  rule: [],
  note: [],
  fact: ["subject"],
  resolution: ["subjects", "decided_by", "rationale_state"],
  commitment: ["debtor", "due", "due_basis", "state"],
  question: ["state"],
  trait: ["person", "self_stated"],
  event: ["occurred", "precision"],
};

/**
 * Free text of `details`: it passes the same detectors as a statement (secrets, payment, injection)
 * and is cleared with it, because it holds what a source said (docs/memory.md §3, §11).
 */
export const DETAIL_TEXT_FIELDS: Readonly<Record<EntryKind, readonly string[]>> = {
  rule: [],
  note: [],
  fact: ["value"],
  resolution: ["rationale", "rationale_quote", "alternatives"],
  commitment: [],
  question: [],
  trait: ["value"],
  event: [],
};

/** Where `details` holds an entity, so a handle is looked for there and never in free text. */
export const DETAIL_ENTITY_FIELDS: Readonly<Record<EntryKind, readonly string[]>> = {
  rule: [],
  note: [],
  fact: ["subject"],
  resolution: ["subjects", "decided_by"],
  commitment: ["debtor", "creditor"],
  question: ["asked_by", "asked_of"],
  trait: ["person"],
  event: ["participants"],
};

/**
 * What each link type of this phase may connect (docs/memory.md, "Edges"); `link_propose` and the
 * structure policy of package 2 enforce it. The first four follow the approval modes like every link
 * and also need the relation verdict (`linkRelationEffect`), because they steer answers.
 * `handed_off_as` points at the entity of a task.
 */
export const MEMORY_LINK_ENDS = {
  corroborates: { from: ["rule"], to: ["rule"] },
  answers: { from: ["rule"], to: ["rule"] },
  motivated_by: { from: ["rule"], to: ["rule"] },
  fulfils: { from: ["source", "rule"], to: ["rule"] },
  handed_off_as: { from: ["rule"], to: ["entity"] },
} as const;
export type MemoryLinkType = keyof typeof MEMORY_LINK_ENDS;
export const RELATION_JUDGED_LINKS = ["corroborates", "answers", "motivated_by", "fulfils"] as const satisfies readonly MemoryLinkType[];
export type RelationJudgedLink = (typeof RELATION_JUDGED_LINKS)[number];
/** The exception of the structure policy when `linkRelationEffect` answers `person`. */
export const RELATION_EXCEPTION = "relation-support";

/** Only a person may supersede these; everything else also goes through a proposal. */
export const PERSON_ONLY_SUPERSEDE: readonly EntryKind[] = ["resolution", "event"];

/** Parses `details` of a stored version of `kind`. */
export function parseDetails(kind: EntryKind, value: unknown): z.ZodSafeParseResult<unknown> {
  return DETAILS[kind].safeParse(value);
}

type Z = z.ZodType;
const variants = <F extends Z, R extends Z, C extends Z, Q extends Z, T extends Z, E extends Z, H extends z.ZodRawShape>(
  details: { rule: z.ZodNull; note: z.ZodNull; fact: F; resolution: R; commitment: C; question: Q; trait: T; event: E },
  head: H,
) =>
  z.discriminatedUnion("kind", [
    z.object({ ...head, kind: z.literal("rule"), details: details.rule }).strict(),
    z.object({ ...head, kind: z.literal("note"), details: details.note }).strict(),
    z.object({ ...head, kind: z.literal("fact"), details: details.fact }).strict(),
    z.object({ ...head, kind: z.literal("resolution"), details: details.resolution }).strict(),
    z.object({ ...head, kind: z.literal("commitment"), details: details.commitment }).strict(),
    z.object({ ...head, kind: z.literal("question"), details: details.question }).strict(),
    z.object({ ...head, kind: z.literal("trait"), details: details.trait }).strict(),
    z.object({ ...head, kind: z.literal("event"), details: details.event }).strict(),
  ]);

/**
 * Reading fields (docs/memory.md, "Reading fields"): what tells a reader without the source what an
 * entry is about and when it applies. Search a and b index them, so they are checked like a statement.
 */
const ReadingText = z.string().trim().min(10).max(300);
const ReadingQuestion = z.object({ lang: z.enum(["de", "en"]), text: z.string().trim().min(5).max(200) }).strict();

export const Reading = z
  .object({
    /** One sentence placing the statement: in which situation, for whom, what for. */
    context: ReadingText,
    /** How someone would later ask, in both languages. */
    questions: z.array(ReadingQuestion).min(2).max(6),
    /** When the entry applies; the short form of a rule or note, null where a kind has no condition. */
    applies_when: ReadingText.nullable(),
  })
  .strict()
  .refine((r) => new Set(r.questions.map((q) => q.lang)).size === 2, { message: ENTRY_REFINE_MESSAGES.questions, path: ["questions"] });
export type Reading = z.infer<typeof Reading>;

export const READING_ORIGINS = ["extractor", "person", "deterministic"] as const;
export const ReadingOrigin = z.enum(READING_ORIGINS);
export type ReadingOrigin = z.infer<typeof ReadingOrigin>;

const withOrigin = <V extends z.ZodType>(value: V) => z.object({ value, origin: ReadingOrigin }).strict();

/** Stored per version, each field with who wrote it; a field nobody supplied is null. */
export const StoredReading = z
  .object({
    context: withOrigin(ReadingText).nullable(),
    questions: withOrigin(z.array(ReadingQuestion).min(1).max(6)).nullable(),
    applies_when: withOrigin(ReadingText).nullable(),
  })
  .strict();
export type StoredReading = z.infer<typeof StoredReading>;

/** What every entry shares with a phase 1 rule, as far as the proposer states it. */
const ENTRY_HEAD = {
  statement: z.string().min(10).max(500),
  said_at: Instant,
  speaker: z.string().min(1).max(200).nullable(),
  relations: z.array(Relation).max(20),
  keywords: Keywords,
  valid_from: Day,
  valid_until: Day.nullable(),
  supersedes: EntryRef.nullable(),
  /** Null: an agent proposed without them; only the extractor must supply them. */
  reading: Reading.nullable(),
};

/** The kind-dependent part of a proposal; `ProposalPort` adds scope, source and origin. */
export const EntryProposalBody = variants(PROPOSED_DETAILS, ENTRY_HEAD);
export type EntryProposalBody = z.infer<typeof EntryProposalBody>;

/** Head of an extracted entry: `said_at`, the timestamp and `speaker` come from the cited segment (D274). */
const EXTRACTED_HEAD = {
  statement: z.string().min(10).max(500),
  /** Number of the segment holding the quote, in the window the model was given. */
  segment: z.number().int().min(1),
  quote: z.string().min(20).max(2000),
  /** The contradiction check compares these, so an extracted entry names them like a proposed one. */
  relations: z.array(Relation).max(20),
  keywords: Keywords,
  valid_from: Day.nullable(),
  valid_until: Day.nullable(),
  /** Candidates of the context pack; any other ref makes the output invalid (D274). */
  supersedes: EntryRef.nullable(),
  corroborates: z.array(EntryRef).max(20),
  answers: z.array(EntryRef).max(20),
  /** A resolution points at what tipped it: a fact, an event or a question. */
  motivated_by: z.array(EntryRef).max(5),
  /** Commitments this source or event shows as kept; a proposal, never a state change by itself. */
  fulfils: z.array(EntryRef).max(5),
  /** Mandatory: an entry without them cannot be found by how someone will ask. */
  reading: Reading,
};

export const ExtractedEntry = variants(EXTRACTED_DETAILS, EXTRACTED_HEAD)
  .refine((e) => e.kind === "resolution" || e.motivated_by.length === 0, { message: ENTRY_REFINE_MESSAGES.motivatedBy, path: ["motivated_by"] })
  .refine((e) => (e.kind !== "rule" && e.kind !== "note") || e.reading.applies_when !== null, {
    message: ENTRY_REFINE_MESSAGES.appliesWhen,
    path: ["reading", "applies_when"],
  });
export type ExtractedEntry = z.infer<typeof ExtractedEntry>;
