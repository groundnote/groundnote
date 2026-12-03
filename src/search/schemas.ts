import { z } from "zod";
import { ENTRY_KINDS } from "../config/memory/kinds.js";
import { Channel, Coverage, LiveEntry } from "../contracts/output.js";
import { PASSAGE_REF } from "../domain/ids.js";
import { Day, Instant, Redacted, type RedactedAs, Relation, RelationKind, RuleId, RuleRef, ScopeName } from "../domain/schemas.js";
import { scopeOfEntityId } from "../graph/ids.js";
import { EntityId } from "../graph/schemas.js";
import { Trust } from "../trust/schemas.js";

/* Search request/response schemas of section 6.5; the shared schemas of 6.1 come from `domain/schemas.ts`. */

const SEARCH_FIELDS = {
  scopes: z.array(ScopeName).min(1).max(20),
  cross_scope: z.boolean().default(false),
  text: z.string().min(1).max(20_000).optional(),
  terms: z.array(z.string().min(1).max(100)).max(20).optional(),
  relation: z.object({ kind: RelationKind, name: z.string().min(1) }).strict().optional(),
  as_of: Day.nullable().default(null),
  /**
   * Absent (the default view, §17.2): proposals come back marked `trust.level: "unconfirmed"` with their exceptions in
   * `trust.exceptions`, except those held for `injection` or `secret`, a lost quote, a suspect speaker label, a missing
   * or failed classification, hidden text (mixed scripts, look-alike words, combining marks, non-ASCII digits) or a
   * replacement; `true`: every proposal, marked; `false`: none.
   */
  include_proposals: z.boolean().optional(),
  limit: z.number().int().min(1).max(50).default(10),
  /** `message` takes `search.reranker.threshold_proactive`. */
  /** No default: the search log names a purpose only when the caller named it (gap report). Absent reads as `lookup`. */
  purpose: z.enum(["lookup", "message"]).optional().describe("message when you search for an incoming message, which keeps fewer weak hits"),
  /** Only these kinds; absent means every kind (docs/memory.md §9), `passage` included (D404). */
  kinds: z
    .array(z.enum([...ENTRY_KINDS, "passage"]))
    .min(1)
    .max(ENTRY_KINDS.length + 1)
    .optional()
    .describe("only heads of these kinds, for example commitment, resolution or passage (a piece of a Notion page)"),
  /** Heads with a counted link to this entity or one of its ancestors (docs/graph.md §11, G8). */
  entity: EntityId.optional().describe("entity/<id> or the bare id"),
};

interface SearchChecked {
  scopes: string[];
  text?: string | undefined;
  terms?: string[] | undefined;
  entity?: string | undefined;
}

function withSearchChecks<T extends z.ZodType<SearchChecked>>(schema: T): T {
  return schema
    .refine((r) => r.text !== undefined || (r.terms?.length ?? 0) > 0, {
      error: "text or terms is required",
    })
    .refine((r) => r.entity === undefined || (new Set(r.scopes).size === 1 && scopeOfEntityId(r.entity) === r.scopes[0]), {
      error: "entity needs exactly one scope, the entity's own",
      path: ["entity"],
    });
}

export const SearchRequest = withSearchChecks(z.object(SEARCH_FIELDS).strict());
export type SearchRequest = z.infer<typeof SearchRequest>;

/** `compact` (default) or the full `SearchResponse`; only the MCP tool takes it (section 9). */
export const SearchDetail = z.enum(["compact", "full"]);
export const SearchToolRequest = withSearchChecks(
  z.object({ ...SEARCH_FIELDS, detail: SearchDetail.default("compact") }).strict(),
);
export type SearchToolRequest = z.infer<typeof SearchToolRequest>;

export const StageState = z.object({
  state: z.enum(["ran", "off", "failed", "budget", "not-allowed", "skipped"]),
  duration_ms: z.number().int().nullable(),
  reason: z.string().nullable(),
});
export type StageState = z.infer<typeof StageState>;

export const EntryKind = z.enum(["rule", "note", "fact", "resolution", "commitment", "question", "trait", "event", "meeting", "mail", "chat", "notion", "attachment", "entity", "passage"]);
/** An entry without link marks: the head's base and the provenance thread (section 6.5). */
export const EntryBase = z.object({
  ref: z.string(),
  kind: EntryKind,
  date: Instant,
  title: z.string(),
  excerpt: z.string().nullable(),
  link: z.string().nullable(),
});
export type EntryBase = z.infer<typeof EntryBase>;
/** Who adopted a rule version (docs/approval-modes.md §9); `null` for proposals and non-rule entries. */
export const Adoption = z.object({
  kind: z.enum(["person", "auto"]),
  at: Instant,
  source: z.string(),
  marking: z.string().nullable(),
});
export type Adoption = z.infer<typeof Adoption>;

/** A group entry; `origin` is that of the link it hangs on, `proposed` = proposed and not yet confirmed (G5). */
export const Entry = EntryBase.extend({
  origin: z.enum(["deterministic", "proposed", "human"]),
  proposed: z.boolean(),
  /** The link was adopted by the approval mode, no person looked at it; absent otherwise. */
  auto_adopted: z.literal(true).optional(),
  adoption: Adoption.nullable(),
  /** A source or thread mail whose text a caller sent itself (D494); absent otherwise and for every other entry. */
  mediated: z.literal(true).optional(),
});
export type Entry = z.infer<typeof Entry>;

const PathItem = z.object({ ref: z.string(), name: z.string(), type: z.string() });
/** An entity linked to the head rule with its path, root first (docs/graph.md §11). */
export const HeadEntity = PathItem.extend({ path: z.array(z.union([PathItem, Redacted])), proposed: z.boolean(), auto_adopted: z.literal(true).optional() });
export type HeadEntity = Omit<z.infer<typeof HeadEntity>, "path"> & { path: (z.infer<typeof PathItem> | RedactedAs<"name" | "type">)[] };

/**
 * How well a head is proven: counted on reading, never stored, and no judgement of a model. Sources are
 * its own and those of counted `corroborates` links; a redacted one still counts, without its channel.
 */
export const Evidence = z.object({
  sources: z.number().int().min(1),
  channels: z.array(z.enum(["jamie", "mail", "chat", "manual", "notion"])),
  confirmed_by: z.enum(["person", "policy", "none"]),
  last_evidence_at: Instant,
});
export type Evidence = z.infer<typeof Evidence>;

export const Head = EntryBase.extend({
  kind: z.enum(ENTRY_KINDS),
  scope: ScopeName,
  status: z.enum(["confirmed", "proposed", "superseded"]),
  unconfirmed: z.boolean(),
  adoption: Adoption.nullable(),
  valid_from: Day,
  valid_until: Day.nullable(),
  expires_on: Day.nullable(),
  superseded_by: RuleId.nullable(),
  last_reviewed_at: Instant,
  age_days: z.number().int(),
  recheck: z.literal("still valid?").nullable(),
  source: z.object({
    kind: z.enum(["jamie", "mail", "chat", "manual", "notion"]),
    id: z.string(),
    quote: z.string(),
    timestamp: z.string().nullable(),
    link: z.string().nullable(),
    /** The source has a tombstone: `quote` is the marker, the statement stays (docs/redaction.md 5.6). */
    redacted: Redacted.shape.redacted.optional(),
    /**
     * A caller sent the source's text itself (`source_store`, D494): sender, date and speakers are its claims, and the
     * statement is judged as from an external sender; absent for a source a feeder, connector or service stored.
     */
    mediated: z.literal(true).optional(),
  }),
  speaker: z.string().nullable(),
  relations: z.array(Relation),
  rank: z.object({
    a: z.number().nullable(),
    b: z.number().nullable(),
    rrf: z.number().nullable(),
    reranker: z.number().min(0).max(1).nullable(),
  }),
  found_via: z.array(z.string()),
  /** Share of the query's term weight (IDF) the head matches (section 7.6a); null for a read. */
  coverage: z.number().min(0).max(1).nullable(),
  /** How many query terms the head matches (any variant); null for a read. */
  matched_terms: z.number().int().min(0).nullable(),
  evidence: Evidence,
  /** Read on every answer from status and decisions (architecture.md §17.2), never stored. */
  trust: Trust,
  /** One line why this head was found: the terms and the shortest piece of its quote that holds them; null for a read. */
  why_found: z.string().nullable(),
  /** For a message only: stage c put every head below its threshold and this best a+b head was kept anyway; cite it as weak. */
  weak: z.literal(true).optional(),
  entities: z.array(HeadEntity).max(10),
});
export type Head = Omit<z.infer<typeof Head>, "entities"> & { entities: HeadEntity[] };

export const GroupKind = z.enum([
  "source",
  "passage",
  "thread",
  "attachment",
  "entity",
  "predecessor",
  "successor",
  "contradicts",
  "same-relation",
]);
export const Group = z.object({
  kind: GroupKind,
  count: z.number().int(),
  /** A redacted entry counts, without title or excerpt (docs/redaction.md 5.6). */
  entries: z.array(z.union([Entry, Redacted])).max(5),
  more: z.number().int(),
});
/** `Redacted` beside `Entry`: the keys it lacks read as absent. */
export type RedactedEntry = RedactedAs<Exclude<keyof Entry, "ref">>;
export type Group = Omit<z.infer<typeof Group>, "entries"> & { entries: (Entry | RedactedEntry)[] };

export const PassageRef = z.string().regex(PASSAGE_REF);

/**
 * Why a passage head was not checked (D408): the check is off, the head came after the first `k`, the search serves a
 * message, or Notion names no newer edit but the stored read came within two minutes of the edit (`settling`, D322).
 */
export const UncheckedReason = z.enum(["off", "beyond-limit", "proactive", "settling"]);
export type UncheckedReason = z.infer<typeof UncheckedReason>;

export const FAILED_REASONS = ["timeout", "budget", "rate-limited", "unreachable", "auth-failed", "token-missing", "gone", "untracked", "no-connector", "invalid", "internal"] as const;
/** Why the check of a passage head failed (D408): a code, or the HTTP status Notion answered with. */
export const FailedReason = z.union([z.enum(FAILED_REASONS), z.string().regex(/^http-[45]\d\d$/)]);
export type FailedReason = (typeof FAILED_REASONS)[number] | `http-${number}`;

/**
 * How current a passage is (D404, D408): `edited_at` is Notion's edit time of the stored version, the one
 * quoted. `checked`: Notion confirmed no edit since, `stale`: the page changed since (queued for the
 * runner), `unchecked: settling`: edited moments before the read, queued to be read again, `failed`: the check
 * gave no answer; `checked_at` is the time Notion answered.
 */
export const Freshness = z.discriminatedUnion("state", [
  z.object({ state: z.literal("unchecked"), edited_at: Instant, checked_at: z.null(), reason: UncheckedReason }),
  z.object({ state: z.literal("checked"), edited_at: Instant, checked_at: Instant, reason: z.null() }),
  z.object({ state: z.literal("stale"), edited_at: Instant, checked_at: Instant, reason: z.null() }),
  z.object({ state: z.literal("failed"), edited_at: Instant, checked_at: z.null(), reason: FailedReason }),
]);
export type Freshness = z.infer<typeof Freshness>;

/** A piece of a Notion page as a head (D404): page text, never a confirmed statement. */
export const PassageHead = z.object({
  ref: PassageRef,
  kind: z.literal("passage"),
  scope: ScopeName,
  /** Title of the page. */
  title: z.string(),
  heading_path: z.array(z.string()).max(10),
  text: z.string(),
  /** = `freshness.edited_at`. */
  date: Instant,
  link: z.string().nullable(),
  source: z.object({ kind: z.literal("notion"), id: z.string(), version: z.number().int().min(1), link: z.string().nullable(), fetched_at: Instant }),
  freshness: Freshness,
  rank: Head.shape.rank,
  found_via: Head.shape.found_via,
  coverage: Head.shape.coverage,
  matched_terms: Head.shape.matched_terms,
  why_found: Head.shape.why_found,
});
export type PassageHead = z.infer<typeof PassageHead>;

export const AnyHead = z.union([Head, PassageHead]);
export type AnyHead = Head | PassageHead;

export function isPassageHead(head: AnyHead): head is PassageHead {
  return head.kind === "passage";
}

export const Bundle = z.object({ head: AnyHead, groups: z.array(Group), line: z.string() });
export interface Bundle {
  head: AnyHead;
  groups: Group[];
  line: string;
}

/**
 * Why a response carries no bundle (section 7.6a); null when it carries at least one.
 * `below-min-coverage` only occurs with `search.min_coverage` > 0; `below-reranker-threshold` only
 * when stage c ran and no head reached its reranker threshold (docs/search/stages-b-c.md §14.2).
 */
export const Abstained = z.object({
  reason: z.enum(["below-min-coverage", "below-reranker-threshold", "no-candidate"]),
  best_coverage: z.number().min(0).max(1).nullable(),
  min_coverage: z.number().min(0).max(1),
});
export type Abstained = z.infer<typeof Abstained>;

export const SearchResponse = z.object({
  coverage: Coverage,
  not_connected: z.array(Channel),
  live: z.array(LiveEntry),
  search_id: z.uuid(),
  scopes: z.array(ScopeName),
  /** `check`: the check before quoting of the first passage heads (D408). */
  stages: z.object({ a: StageState, b: StageState, c: StageState, check: StageState }),
  query: z.object({
    terms: z.array(z.string()),
    variants: z.record(z.string(), z.array(z.string())),
  }),
  bundles: z.array(Bundle),
  abstained: Abstained.nullable(),
});
export type SearchResponse = Omit<z.infer<typeof SearchResponse>, "bundles"> & { bundles: Bundle[] };

/** `detail: "full"` over MCP: the full answer within the same size cap, whole bundles dropped from the end (practice test Q4). */
export const FullSearchAnswer = SearchResponse.extend({ truncated: z.object({ omitted: z.number().int().min(1) }).nullable() });
export type FullSearchAnswer = SearchResponse & { truncated: { omitted: number } | null };

/** A group of a compact bundle: its count and the refs of its newest entries (section 9, compact). */
export const CompactGroup = z.object({
  kind: GroupKind,
  count: z.number().int(),
  refs: z.array(z.string()).max(5),
  /** The refs among `refs` whose link is proposed and not yet confirmed (G5); absent when none is. */
  proposed_refs: z.array(z.string()).min(1).max(5).optional(),
  /** The refs among `refs` whose link the approval mode adopted; absent when none is. */
  auto_adopted_refs: z.array(z.string()).min(1).max(5).optional(),
});
export type CompactGroup = z.infer<typeof CompactGroup>;

export const CompactHead = z.object({
  ref: z.string(),
  kind: Head.shape.kind,
  status: Head.shape.status,
  /** Who adopted the version (docs/approval-modes.md §9, D89): the marking survives the compact form. */
  adoption: Head.shape.adoption,
  scope: ScopeName,
  title: z.string(),
  quote: z.string(),
  date: Instant,
  valid_from: Day,
  valid_until: Day.nullable(),
  expires_on: Day.nullable(),
  recheck: Head.shape.recheck,
  source: Head.shape.source.omit({ quote: true }),
  coverage: Head.shape.coverage,
  /** Only when more than its own source proves it; one source, its kind, adoption and date are in the head already. */
  evidence: Head.shape.evidence.optional(),
  trust: Head.shape.trust,
  why_found: Head.shape.why_found,
  weak: Head.shape.weak,
});
export type CompactHead = z.infer<typeof CompactHead>;

/** The compact passage head: the full one without its ranks and match counts. */
export const CompactPassageHead = PassageHead.pick({ ref: true, kind: true, scope: true, title: true, heading_path: true, text: true, date: true, source: true, freshness: true, coverage: true, why_found: true });
export type CompactPassageHead = z.infer<typeof CompactPassageHead>;

export const CompactBundle = z.object({ head: z.union([CompactHead, CompactPassageHead]), groups: z.array(CompactGroup), line: z.string() });
export type CompactBundle = z.infer<typeof CompactBundle>;

/** A group entry listed once per response, however many bundles name it. */
export const RelatedEntry = EntryBase.pick({ ref: true, kind: true, date: true, title: true });
export type RelatedEntry = z.infer<typeof RelatedEntry>;

/**
 * The MCP default (section 9): no `source` group (it is `head.source`), group entries by ref and
 * each once in `related`, query terms without variants, at most `SEARCH_COMPACT_MAX_CHARS`.
 */
export const CompactSearchResponse = SearchResponse.omit({ bundles: true, query: true }).extend({
  query: SearchResponse.shape.query.pick({ terms: true }),
  bundles: z.array(CompactBundle),
  related: z.array(RelatedEntry),
  /**
   * What the size cap left out: whole bundles from the end, then group refs of the first bundle,
   * then the end of its quote or passage text (cut with an ellipsis); null when nothing was.
   */
  truncated: z
    .object({
      omitted: z.number().int().min(0),
      omitted_refs: z.number().int().min(1).optional(),
      quote_cut: z.literal(true).optional(),
    })
    .nullable(),
});
export type CompactSearchResponse = z.infer<typeof CompactSearchResponse>;

const Verdict = z.enum(["relevant", "irrelevant"]);
/** A passage ref names no scope, so its verdict does (D404); the scope must have logged the search. */
export const FeedbackItem = z.union([z.object({ ref: RuleRef, verdict: Verdict }).strict(), z.object({ ref: PassageRef, scope: ScopeName, verdict: Verdict }).strict()]);
export type FeedbackItem = z.infer<typeof FeedbackItem>;

export const FeedbackRequest = z
  .object({
    bundles: z.array(FeedbackItem).max(50),
    missing: z.array(RuleRef).max(50),
  })
  .strict()
  .refine((f) => f.bundles.length + f.missing.length > 0, {
    error: "bundles or missing must not be empty",
  });
export type FeedbackRequest = z.infer<typeof FeedbackRequest>;
