import type { HandoffStatusEvent, OutboundEntry } from "./connector.js";
import type { ExtractedEntry, EntityRef, EntryKind, EntryProposalBody, EntryRef, RelationJudgedLink, StoredReading } from "./kinds.js";
import type { ContextPack, ExtractionOutcome, QuoteSupportVerdict, RelationVerdict } from "./extraction.js";
import type { RedactionTable } from "../db/redaction-columns.js";
import type { EnsureRequest, EnsureResult, Identifier, IdentityMatch, MergeRecord, Sighting } from "./identity.js";
import type { Redacted } from "../domain/schemas.js";
import type { EntryLine, KnowledgePage, OpenItems, OpenQuery, Timeline, TimelineQuery } from "./output.js";

/**
 * The seams between the packages (docs/memory.md §12). Everything here has a fake in `fakes/`, and
 * only the integration package connects real implementations.
 */

/** The source of a proposal: an id of `source`, and the quote that the writer checks. */
export interface ProposalSourceRef {
  id: string;
  /** Null for a source that was never read, a `manual` one. */
  version: number | null;
  quote: string;
  timestamp_s: number | null;
  link: string | null;
}

/** Who proposes: an agent over MCP or HTTP, or one extraction job. */
export type ProposalOrigin = { by: "agent"; grant: string; can_read: boolean } | { by: "extraction"; job: string; profile_hash: string };

/** An attachment names no text: it never goes to JEV. Never caller input: see `ProposalPort.propose`. */
export type SupportWindow = { from: "segments" | "excerpt" | "quote"; window: string } | { from: "attachment" };

export interface EntryProposal {
  scope: string;
  body: EntryProposalBody;
  source: ProposalSourceRef;
  origin: ProposalOrigin;
  /**
   * Links filed together with the proposal from its rule, `confidence` null (D416); a link the graph refuses falls away
   * alone (`links_dropped`). They wait for the proposal, then for the relation judge, and end with it when it is replaced
   * or expires.
   */
  corroborates: readonly EntryRef[];
  answers: readonly EntryRef[];
  motivated_by: readonly EntryRef[];
  fulfils: readonly EntryRef[];
}

/** `links_dropped`: the named links that fell away (D416), present only when one did. */
export type ProposalResult =
  /** `exception` is what sent it to a person, null when the mode adopted it or simply queued it. */
  | { outcome: "created"; ref: EntryRef; status: "proposed" | "confirmed"; exception: string | null; links_dropped?: number }
  /** Written and not adopted: the judge has yet to answer, and package 1 goes on through `settle`. */
  | { outcome: "waiting"; ref: EntryRef; links_dropped?: number }
  /**
   * Nothing was written. Without `match`: same source, same normalized quote, same kind. `match: "statement"`: the same
   * statement of the same source under another quote, kept as a further `proposal_key` row of `ref` (D437).
   */
  | { outcome: "duplicate"; ref: EntryRef; match?: "statement" }
  /**
   * Nothing new was filed: the same statement (`statementKey`) of another source is a head already, so this source
   * corroborates it through the code-written link `link` (architecture.md §17.4, V8); or, from `settle`, the ground
   * `two-sources` kept this proposal as evidence of the operator's statement `ref` (V9).
   */
  | { outcome: "corroborated"; ref: EntryRef; link: string }
  | { outcome: "refused"; code: string; remedy: string };

/** Package 1 implements it on `intake()`; package 3 and any agent surface write through it. */
export interface ProposalPort {
  /**
   * Runs `intake()` and never asks the judge: no reply and no reply time may depend on a verdict (D133),
   * and nothing leaves the server before the secret scan. Where `jev_uses` holds `support` a proposal
   * that intake took is written and answered `waiting`, for every caller alike. Where it does not, so does a
   * proposal whose quote or, for a resolution, `rationale_quote` stands in a mail attachment: `settle` sends
   * it to a person (D414).
   */
  propose(proposal: EntryProposal): Promise<ProposalResult>;
  /**
   * Package 1 calls it after the commit, the first time with `waited_hours` 0, and asks the judge here.
   * The window is built here and never taken from the caller: the stored segments around the verified
   * quote, `from: "attachment"` for a quote from a mail attachment, also for an agent without `read`, the quote alone for a source without
   * segments, when the window holds a secret, or for an agent without `read` (`can_read`): retract
   * tells it whether a proposal was adopted, so a verdict on text it cannot read would reach it. The verdict acts through `quoteSupportEffect`. It
   * decides anew: mode, mandatory exceptions, `isBlocked` and `adoptionPaused` as they stand now, so a
   * late `supported` overtakes no gate that went red meanwhile. The wait ends at
   * `JUDGE_RETRY_WINDOW_HOURS`. Anything not waiting is refused with `not-waiting`.
   */
  settle(ref: EntryRef, waited_hours: number): Promise<ProposalResult>;
  /** Package 2 asks it for each end of a link: stored, a waiting proposal looks like any `proposed` one. */
  isWaiting(ref: EntryRef): boolean;
  /**
   * D410: the job `job` of source version `version` ended `done` or `empty`. While that version is still the newest
   * own one, the open, never-confirmed extraction proposals of older versions are replaced without a successor.
   * Answers how many; never called for any other result.
   */
  retireOutdated(scope: string, source: string, version: number, job: string): number;
}

/** Package 2 implements it; packages 3, 4 and 5 ask it. */
export interface IdentityPort {
  /**
   * Runs the fixed stages over everything one channel shows of one person. A deterministic hit also
   * attaches the other deterministic sightings; stage `none` creates `unconfirmed` and keeps them.
   * Stage 1 never reads a row of origin `proposed`: such a row gives stage `pending`.
   */
  resolve(scope: string, sightings: readonly Sighting[]): Promise<IdentityMatch>;
  /**
   * The entity of a model's `NewEntity`: found by a deterministic sighting or by an earlier call for
   * the same source, type and normalized name, otherwise created as `unconfirmed`.
   */
  ensure(scope: string, request: EnsureRequest): Promise<EnsureResult>;
  identifiersOf(scope: string, entity: EntityRef): Promise<readonly Identifier[]>;
  /** The entity that a possibly merged ref stands for now, and the record of the last step. */
  currentOf(scope: string, entity: EntityRef): Promise<{ entity: EntityRef; merge: MergeRecord | null }>;
}

/** What a renderer may see of an entry; `details` is the stored shape of its kind. */
export interface RenderableEntry {
  line: EntryLine;
  details: unknown;
  reading: StoredReading | null;
  speaker: string | null;
  sourceTitle: string | null;
}

/** Package 1 provides one per kind, package 5 reads them for pages and bundles. */
export interface KindRenderer {
  readonly kind: EntryKind;
  /** One line of text; foreign text in it stays foreign, `src/security/model-output.ts` frames it. */
  line(entry: RenderableEntry): string;
  /** The label of a page section row, in the language of the page. */
  label(): string;
}
export type KindRenderers = Readonly<Record<EntryKind, KindRenderer>>;

/** The numbers of the nightly run (docs/memory.md §10). */
export const QUALITY_METRICS = [
  "capture_recall_commitments",
  "capture_recall_other",
  "capture_precision",
  "quote_rejection_rate",
  "hit_at_5_conversation",
  "false_alarms_proactive",
  "superseded_in_top_5",
  "resolution_deterministic",
  "resolution_proposed_precision",
  "person_duplicates",
  "statements_with_ref",
  "summary_sentences_with_ref",
  "auto_adoption_retract_rate",
] as const;
export type QualityMetric = (typeof QUALITY_METRICS)[number];

/** Reported and never a gate: a low rate that stopped auto-adoption would keep itself low. */
export const REPORTED_METRICS = ["autonomy_rate"] as const;

/** Below these a whole scope falls back to approval by a person, whatever the kind. */
export const HARD_QUALITY_METRICS = ["capture_recall_commitments", "superseded_in_top_5"] as const satisfies readonly QualityMetric[];

/** Package 6 implements it; the intake of package 1, the link adoption of package 2 and the proactive hints of package 5 obey it. */
export interface QualityGatePort {
  /** Synchronous: `intake()` asks inside its transaction. True: `quality-gate` applies. */
  isBlocked(scope: string, kind: EntryKind): boolean;
  /** True while a hard metric is red: nothing is adopted without a person, and nothing stops. */
  adoptionPaused(scope: string): boolean;
  proactivePaused(scope: string): boolean;
  /** What is red now, for `/v1/status`, `doctor` and the daily overview. */
  red(scope: string): readonly QualityMetric[];
}

export type HandoffResult =
  | { outcome: "created"; external_ref: string }
  /** Found by key: an earlier attempt got through and only its answer was lost. */
  | { outcome: "already-there"; external_ref: string }
  /** Only a confirmed, open commitment can be handed off, never directly from an extraction run. */
  | { outcome: "refused"; code: "not-confirmed" | "not-open" | "no-target" };

/** Package 5 implements it. A scope without a target still has its open items. */
export interface HandoffPort {
  handoff(scope: string, commitment: EntryRef): Promise<HandoffResult>;
  /** Decision 1 of 2026-11-06: a foreign task writer reports what it created. */
  report(scope: string, commitment: EntryRef, external: { system: string; ref: string }): Promise<void>;
  /** A dated status or due change; only the decision path turns it into `state`. */
  statusChanged(scope: string, event: HandoffStatusEvent): Promise<void>;
  outbound(scope: string, commitment: EntryRef): Promise<OutboundEntry | null>;
}

/** Why `state` changes: never without a proven reason (docs/memory.md §3). */
export type StateCause =
  | { by: "source"; ref: string; quote: string }
  | { by: "event"; system: string; external_ref: string; at: string }
  | { by: "person"; grant: string };

export type StateResult = { outcome: "changed"; ref: EntryRef } | { outcome: "unchanged"; ref: EntryRef } | { outcome: "refused"; code: string };

/** Package 1 implements it on the decision path; package 5 and the care jobs change state only here. */
export interface EntryStatePort {
  setCommitmentState(scope: string, commitment: EntryRef, state: "open" | "done" | "dropped", cause: StateCause): Promise<StateResult>;
  setQuestionState(scope: string, question: EntryRef, state: "open" | "dropped", cause: StateCause): Promise<StateResult>;
  /** `answered` needs the entry that answers. */
  answerQuestion(scope: string, question: EntryRef, answeredBy: EntryRef, cause: StateCause): Promise<StateResult>;
  markHandedOff(scope: string, commitment: EntryRef, mark: { system: string; ref: string }): Promise<StateResult>;
}

export interface EntryFilter {
  scope: string;
  kinds?: readonly EntryKind[];
  /** Entries linked to this entity, with its descendants; `line.via` says which. */
  entity?: EntityRef;
  /** Only commitments or questions in one of these states. */
  states?: readonly string[];
  /** Confirmed, open and not handed off. */
  handoffPending?: boolean;
  /** Calendar days of `said_at`, both inclusive. */
  from?: string;
  to?: string;
  includeProposed: boolean;
  /** With `includeProposed`: only proposals still in the queues (`open_proposal`), not the expired ones (D393). */
  openProposalsOnly?: boolean;
  /** With `includeProposed`: the default view of architecture.md §17.2 (D445), without the proposals it holds for a person; set from `KnowledgeView`. */
  defaultView?: boolean;
  limit: number;
}

/** Package 1 implements it: columns it migrates are read only through here. */
export interface EntryReadPort {
  /** A redacted entry is left out. */
  list(filter: EntryFilter): Promise<readonly RenderableEntry[]>;
  /** A redacted entry answers its `Redacted` shape, never a `details` that no longer parses. */
  get(scope: string, ref: EntryRef): Promise<RenderableEntry | Redacted | null>;
}

/**
 * Whether a page read may settle the shared page cache (`write`) or must leave it as it is (`read`): an agent grant
 * reads with `read`, so it writes no shared state and starts no summary booked to no grant (architecture.md §5.4).
 */
export type KnowledgeCache = "write" | "read";

/**
 * Which proposals a page or timeline lists (architecture.md §17.2, §17.10 V1b): `default` leaves out those the default view
 * holds for a person, as MCP and HTTP `/v1` read; `all` lists them too, for the approval pages and the quality suites.
 */
export type KnowledgeView = "default" | "all";

/** Package 5 implements it; package 6 measures its suites through it, package `view` renders it. */
export interface KnowledgeReadPort {
  page(scope: string, entity: EntityRef, cache: KnowledgeCache, view: KnowledgeView): Promise<KnowledgePage | null>;
  timeline(scope: string, query: TimelineQuery, view: KnowledgeView): Promise<Timeline>;
  open(query: OpenQuery): Promise<OpenItems>;
}

/** Package 3 implements it; package 6 runs capture cases through it, and nothing is proposed. */
export interface ExtractionProbe {
  extract(pack: ContextPack): Promise<{ outcome: ExtractionOutcome; entries: readonly ExtractedEntry[] }>;
}

/**
 * `stillSendable`: whether the window may still leave, asked by the port right before every request it sends (after the
 * wait for a place, before a retry); false sends nothing more and answers `not-judged/failed` (D471).
 */
export type QuoteSupportRequest = SupportWindow & { scope: string; statement: string; stillSendable: () => boolean };

/**
 * Package 3 implements it and `ProposalPort.settle` of package 1 calls it, for every proposal. Answers
 * `not-judged/off` where `memory.scopes.<s>.jev_uses` lacks `support`, the default: quote windows leave
 * the server only by an operator's decision per scope. For an attachment, whether that use is on or off,
 * it answers `not-judged/attachment` and sends nothing: such a proposal goes to a person (D414).
 * Its verdict acts only through `quoteSupportEffect`.
 */
export interface QuoteSupportPort {
  judge(request: QuoteSupportRequest): Promise<QuoteSupportVerdict>;
}

/**
 * One item of the weekly sample for the sample judge (D479): the adopted statement and the window of its stored source,
 * built by the caller from the source alone. `stillSendable` as for {@link QuoteSupportRequest}: asked right before every
 * request the port sends, after each wait; false sends nothing more and answers `failed`.
 */
export interface SampleJudgeRequest {
  scope: string;
  kind: string;
  statement: string;
  window: string;
  stillSendable: () => boolean;
}

/** `answer` is unchecked model output: the caller parses it and checks its evidence against the stored source. */
export type SampleJudgeResult = { judged: true; answer: unknown } | { judged: false; reason: "off" | "budget" | "failed" };

/**
 * A model call without tools that classifies one sampled adoption against its source (D479). Its answer only measures:
 * the caller stores class, reason and the checked evidence position, never the model's text, and nothing it answers
 * reaches the brake, a decision or a retract.
 */
export interface SampleJudgePort {
  judge(request: SampleJudgeRequest): Promise<SampleJudgeResult>;
}

export interface RelationRequest {
  scope: string;
  link_type: RelationJudgedLink;
  from: { ref: string; statement: string };
  to: { ref: string; statement: string };
  /**
   * Whether the two texts may still leave, asked by the port right before every request it sends (after the wait for a
   * place, before a retry); false sends nothing more and answers `not-judged/failed` (D472).
   */
  stillSendable: () => boolean;
}

/**
 * Package 1 implements it. Answers `not-judged` where `memory.scopes.<s>.jev_uses` lacks `relation`.
 * Acts only through `linkRelationEffect`. It is asynchronous and `intake()` is not: see `LinkSettlePort`.
 */
export interface RelationJudgePort {
  judge(request: RelationRequest): Promise<RelationVerdict>;
}

export type LinkSettleResult =
  | { outcome: "adopted" }
  /** The judge has yet to answer, or an end is still `waiting`: only that end's `settle` starts the clock. */
  | { outcome: "waiting" }
  /** `exception` is `relation-support`, or the gate that stopped it. */
  | { outcome: "person"; exception: string }
  | { outcome: "refused"; code: "not-waiting" };

/**
 * Package 2 implements it. Intake writes a link of `RELATION_JUDGED_LINKS` as `proposed` and adopts
 * nothing. After the
 * commit package 2 asks `RelationJudgePort`, retries for
 * `JUDGE_RETRY_WINDOW_HOURS` while the answer is `wait`, and settles here. Each call decides anew,
 * here and not in the caller: both ends still confirmed (a source has no such state and counts as
 * confirmed), every deterministic check, mode, mandatory exceptions, `adoptionPaused`. A link that
 * fails the first two gets the exception `relation-support` whatever the verdict. An end that is
 * still `waiting` in `ProposalPort` is neither confirmed nor rejected: the link answers `waiting`
 * without asking the judge, and `waited_hours` counts from that end's `settle`.
 */
export interface LinkSettlePort {
  settle(scope: string, link_id: string, verdict: RelationVerdict, waited_hours: number): Promise<LinkSettleResult>;
}

/** The part of a connection a listener writes with, so the contract does not depend on `src/db`. */
export interface WriteConnection {
  prepare(sql: string): { run(...params: unknown[]): unknown };
}

export interface SourceVersionStored {
  scope: string;
  source_id: string;
  version: number;
  /** False for a connector with `extract: "off"`: the job ends as `skipped`, so the result still exists. */
  extract: boolean;
}

/**
 * Package 3 implements it, the writer of a source version calls it in its own transaction: a version
 * and its job exist together or not at all (docs/memory.md §2).
 */
export interface SourceVersionListener {
  stored(tx: WriteConnection, event: SourceVersionStored): void;
}

/** A row rebuilt on demand (`knowledge_page`, context packs): a tombstone on one of `keys` deletes it. */
export interface DerivedTarget {
  table: string;
  keys: { rule?: string; source?: string; entity?: string };
}

/**
 * Every package with a new table declares it here, including `rule_version.details`; package 7 adds
 * `tables()` to the registry of `src/db/redaction-columns.ts` and `derived()` to the purge.
 */
export interface RedactionTargets {
  tables(): readonly RedactionTable[];
  derived(): readonly DerivedTarget[];
}
