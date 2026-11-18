import { z } from "zod";
import { ENTITY_ID } from "../graph/ids.js";
import { Day, Instant, ScopeName } from "../domain/schemas.js";
import { Trust } from "../trust/schemas.js";
import { LiveHint } from "./connector.js";
import { IdentifierKind } from "./identity.js";
import { AT_PRECISION, EntityRef, EntryKind } from "./kinds.js";

/** Answers (docs/memory.md §9): every statement carries its ref, date, source kind and origin. */

/**
 * The autonomy rate every package names in `docs/memory/<package>.md`: the share adopted without a
 * person, at unchanged precision. Null where a package adopts nothing itself; package 8 sets the target.
 */
export const AutonomyMeasure = z
  .object({
    package: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
    proposals: z.number().int().min(0),
    adopted_without_person: z.number().int().min(0),
    rate: z.number().min(0).max(1).nullable(),
    precision: z.number().min(0).max(1).nullable(),
    measured_at: Instant,
  })
  .strict()
  .refine((m) => m.adopted_without_person <= m.proposals, { message: "more adopted than proposed", path: ["adopted_without_person"] })
  .refine((m) => (m.proposals === 0 ? m.rate === null : m.rate === m.adopted_without_person / m.proposals), {
    message: "rate is adopted_without_person / proposals",
    path: ["rate"],
  });
export type AutonomyMeasure = z.infer<typeof AutonomyMeasure>;

/** Characters of one MCP answer; the budget of `search_rules` applies to every new tool (P2). */
export const MCP_ANSWER_MAX_CHARS = 30_000;

/** A ref with its version: a statement always names the wording it came from. */
export const VersionedEntryRef = z.string().regex(/^rule\/[a-z][a-z0-9-]{1,39}-\d{4,}@[1-9]\d*$/);
export const EntryOrigin = z.enum(["person-confirmed", "auto-adopted", "proposed"]);
export type EntryOrigin = z.infer<typeof EntryOrigin>;
export const SOURCE_KINDS = ["jamie", "mail", "chat", "manual", "notion", "clickup"] as const;
export const SourceKind = z.enum(SOURCE_KINDS);
export type SourceKind = z.infer<typeof SourceKind>;
/** What can be connected to a scope; `not_connected` names what is not. */
export const CHANNELS = ["jamie", "outlook", "teams", "gmail", "proton", "notion", "clickup"] as const;
export const Channel = z.enum(CHANNELS);
export type Channel = z.infer<typeof Channel>;

export const Coverage = z.enum(["covered", "partial", "none"]);
export type Coverage = z.infer<typeof Coverage>;

/** The smallest citable statement; no answer schema offers one without these fields. */
export const EntryLine = z
  .object({
    ref: VersionedEntryRef,
    kind: EntryKind,
    statement: z.string().min(1).max(500),
    said_at: Instant,
    source_kind: SourceKind,
    origin: EntryOrigin,
    recheck: z.boolean(),
    /** Number of further sources that say the same: "2 sources" (`corroborates`). */
    corroborated_by: z.number().int().min(0),
    /** Set when the entry hangs on a descendant of the page's entity. */
    via: z.array(z.string().min(1).max(200)).max(32).nullable(),
    /** Read like `origin`, never stored (architecture.md §17.2); a level other than `confirmed` makes the line a hint. */
    trust: Trust,
  })
  .strict();
export type EntryLine = z.infer<typeof EntryLine>;

export const LiveEntry = z
  .object({
    entity: EntityRef,
    system: z.string().min(1).max(32),
    hint: LiveHint,
    /** Always there: the state of a foreign system is fetched there, never answered here. */
    note: z.string().min(1).max(200),
  })
  .strict();
export type LiveEntry = z.infer<typeof LiveEntry>;

/** Part of every answer: what the answer can vouch for and what it cannot see. */
const ENVELOPE = {
  coverage: Coverage,
  not_connected: z.array(Channel),
  live: z.array(LiveEntry),
};

const page = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), total: z.number().int().min(0), truncated: z.boolean() }).strict();

const SummarySentence = z.object({ text: z.string().min(1).max(600), refs: z.array(VersionedEntryRef).min(1) }).strict();

/** Sections in display order. */
export const KNOWLEDGE_SECTIONS = ["facts", "resolutions", "commitments_by", "commitments_to", "questions", "traits", "rules", "notes", "events"] as const;
export type KnowledgeSection = (typeof KNOWLEDGE_SECTIONS)[number];

export const KnowledgePage = z
  .object({
    ...ENVELOPE,
    entity: EntityRef,
    path: z.array(z.object({ ref: EntityRef, name: z.string().min(1).max(200) }).strict()).min(1),
    aliases: z.array(z.string().min(1).max(200)),
    identifiers: z
      .array(z.object({ kind: IdentifierKind, system: z.string().nullable(), value: z.string().min(1).max(320) }).strict()),
    /** Set when this entity was merged: the ref of the target (docs/memory.md §4). */
    merged_into: EntityRef.nullable(),
    summary: z.array(SummarySentence).max(8).nullable(),
    sections: z
      .object({
        facts: page(EntryLine),
        resolutions: page(EntryLine),
        commitments_by: page(EntryLine),
        commitments_to: page(EntryLine),
        questions: page(EntryLine),
        traits: page(EntryLine),
        rules: page(EntryLine),
        notes: page(EntryLine),
        events: page(EntryLine),
      })
      .strict(),
    built_at: Instant,
    /** Hash over the confirmed lines only (per section limit, the same in every view), identifiers and entity version; a cache key, never a truth. */
    input_hash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type KnowledgePage = z.infer<typeof KnowledgePage>;

/** Queries come as strings over HTTP, so a number is coerced as in `graph/page.ts`. */
const Limit = (max: number) => z.coerce.number().int().min(1).max(max).optional();
const EntityId = z.string().regex(ENTITY_ID);

export const KnowledgeQuery = z.object({ id: EntityId, limit: Limit(200) }).strict();

const TimelineSource = z
  .object({
    type: z.literal("source"),
    at: Instant,
    ref: z.string().min(1).max(1200),
    source_kind: SourceKind,
    version: z.number().int().min(1),
    title: z.string().min(1).max(500).nullable(),
  })
  .strict();
const TimelineEntry = z
  .object({
    type: z.literal("entry"),
    /** `Instant`, `Day` or `YYYY-MM` for an event of that precision, otherwise `said_at`. */
    at: z.string().min(7).max(30),
    precision: z.enum(["instant", "day", "month"]),
    line: EntryLine,
  })
  .strict()
  .refine((item) => AT_PRECISION[item.precision].safeParse(item.at).success, { message: "at does not fit precision", path: ["at"] });

export const Timeline = z
  .object({
    ...ENVELOPE,
    items: z.array(z.discriminatedUnion("type", [TimelineSource, TimelineEntry])),
    truncated: z.boolean(),
  })
  .strict();
export type Timeline = z.infer<typeof Timeline>;

export const TimelineQuery = z
  .object({ entity: EntityId, from: Day.optional(), to: Day.optional(), limit: Limit(500) })
  .strict();
export type TimelineQuery = z.infer<typeof TimelineQuery>;

const OpenCommitment = z
  .object({
    line: EntryLine,
    debtor: EntityRef,
    creditor: EntityRef.nullable(),
    due: z.union([Day, z.literal("none")]),
    due_basis: z.enum(["stated", "derived"]),
    /** Computed for the answer, stored nowhere (docs/memory.md §3). */
    overdue: z.boolean(),
    handed_off: z.object({ system: z.string().min(1).max(32), ref: z.string().min(1).max(200) }).strict().nullable(),
  })
  .strict();
const OpenQuestion = z
  .object({ line: EntryLine, asked_by: EntityRef.nullable(), asked_of: EntityRef.nullable() })
  .strict();
const OpenProposal = z.object({ line: EntryLine, since: Instant }).strict();

export const OpenItems = z
  .object({
    ...ENVELOPE,
    commitments: page(OpenCommitment),
    questions: page(OpenQuestion),
    rechecks: page(EntryLine),
    proposals: page(OpenProposal),
  })
  .strict();
export type OpenItems = z.infer<typeof OpenItems>;

/** `handoff=pending`: confirmed, open and not handed off, what a foreign task writer reads. */
export const OpenQuery = z
  .object({
    scope: ScopeName,
    entity: EntityId.optional(),
    person: EntityId.optional(),
    handoff: z.literal("pending").optional(),
    limit: Limit(200),
  })
  .strict();
export type OpenQuery = z.infer<typeof OpenQuery>;
