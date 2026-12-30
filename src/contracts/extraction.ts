import { createHash } from "node:crypto";
import { z } from "zod";
import { Day, Instant, ScopeName } from "../domain/schemas.js";
import { DEFAULT_ENTITY_TYPES, EntityType } from "../graph/config.js";
import { NewEntity } from "./identity.js";
import { DETAIL_ENTITY_FIELDS, EntityRef, EntryKind, EntryRef, ExtractedEntry, NewEntityHandle, TraitKey } from "./kinds.js";

/**
 * The extractor (docs/memory.md §2): a model without tools reads a source and a context pack built by
 * code and returns structured entries, which the code checks and hands to `propose()`.
 */

/** Above this many entries of one source the mandatory exception `volume` applies. */
export const MAX_ENTRIES_PER_SOURCE = 30;

/**
 * The grant a proposal of the extractor carries in intake, its `changed_by`. No caller can hold it: grant ids are
 * `<kind>:<seq>` (`OpsStore.createGrant`), so the standing policy reads it as the extraction's yield (P-10643).
 */
export const EXTRACTION_GRANT = "service:extraction";
/** Above this the output is refused outright; `volume` keeps a person in the loop below it. */
export const MAX_ENTRIES_HARD = 200;
export const MAX_CANDIDATES = 20;
/** Waits of a transient failure, in seconds; after the last one the job is `failed`. */
export const RETRY_DELAYS_S = [60, 600, 3600, 21_600, 86_400] as const;
/** The error code of a job that a failure inside `deliver` ended, before `:` and the error's class. */
export const DELIVER_FAILED = "deliver-failed";
/** The error code of a job that reached `max_tokens_per_job`, before `:` and the limit then in force. */
export const TOKEN_LIMIT = "token-limit";
/**
 * The error code of a job whose grant, its whole estimated need and not cut by the rest of `max_tokens_per_job`, ran out
 * below that limit (D451), before `:` and the `estimateMark` then in force: raising the limit would not have carried it.
 */
export const TOKEN_ESTIMATE_EXHAUSTED = "token-estimate-exhausted";
/** An invalid output gets this many more attempts, carrying the remedy of the check. */
export const INVALID_OUTPUT_RETRIES = 1;
/** A source version without a result after this long turns `doctor` red. */
export const RESULT_DEADLINE_HOURS = 24;

export const JOB_STATES = ["queued", "claimed", "batched", "retry_wait", "budget", "done", "empty", "skipped", "failed", "rejected_output"] as const;
export const JobState = z.enum(JOB_STATES);
export type JobState = z.infer<typeof JobState>;
/** States that count as the one result of a source version per profile; `budget` waits and is released. */
export const RESULT_STATES: readonly JobState[] = ["done", "empty", "skipped", "failed", "budget", "rejected_output"];

export const SKIP_REASONS = ["provider-not-allowed", "kind-disabled", "source-redacted", "connector-extract-off", "version-replaced"] as const;
export const SkipReason = z.enum(SKIP_REASONS);

/**
 * Attachments of a mail the extraction did not read in full, by `n` (D414). Only jobs that ended before D436 carry it:
 * since then every attachment is read whole, and nothing writes it again.
 */
const AttachmentsNotRead = z.array(z.number().int().min(1)).min(1).max(200);

/**
 * The single result of a source version per profile; `done` and `skipped` say how many or why. A result from
 * before D436 may name the attachments it did not read in full (D414). `done` names how many
 * links of its proposals fell away (D416), and how many of their relations for a kind outside `graph.relation_kinds`
 * (D501); absent when none did. `POST /v1/extraction/jobs/:id/result` leaves the second out of its answer.
 */
export const ExtractionOutcome = z.discriminatedUnion("state", [
  z.object({ state: z.literal("done"), entries: z.number().int().min(1), attachments_not_read: AttachmentsNotRead.optional(), links_dropped: z.number().int().min(1).optional(), relations_dropped: z.number().int().min(1).optional() }).strict(),
  z.object({ state: z.literal("empty"), attachments_not_read: AttachmentsNotRead.optional() }).strict(),
  z.object({ state: z.literal("skipped"), reason: SkipReason }).strict(),
  z.object({ state: z.literal("failed"), error: z.string().min(1).max(200) }).strict(),
  /** `job-limit` (D436): the job needs `need` tokens with one retry, more than `max_tokens_per_job` of its kind or over 200 windows; it waits without a call. */
  z.object({ state: z.literal("budget"), reason: z.literal("job-limit").optional(), need: z.number().int().min(1).optional() }).strict(),
  z.object({ state: z.literal("rejected_output"), issues: z.array(z.string().min(1).max(500)).min(1).max(50) }).strict(),
]);
export type ExtractionOutcome = z.infer<typeof ExtractionOutcome>;

export const ExtractionProfile = z
  .object({
    prompt_version: z.string().min(1).max(50),
    model: z.string().min(1).max(100),
    kinds: z.array(EntryKind).min(1),
  })
  .strict();
export type ExtractionProfile = z.infer<typeof ExtractionProfile>;

/**
 * `profile_hash`: a change in any part means a new job for every source version it covers. The ruleset of the
 * classification is no part (D411): only its secret scan can end a job, and those jobs are queued again instead.
 */
export function profileHash(profile: ExtractionProfile): string {
  const canonical = JSON.stringify([profile.prompt_version, profile.model, [...profile.kinds].sort()]);
  return createHash("sha256").update(canonical).digest("hex");
}

/** A ruleset version as `RULESET` names it (`r1`, `r12`). */
export const RulesetVersion = z.string().regex(/^r[1-9]\d*$/);

/**
 * The profile with the ruleset, the formula `profile_hash` had before D411: what the quality gate measures (D347),
 * so its fingerprint keeps its value, and the key by which the open of a scope file rewrites the stored hashes of jobs.
 */
export function rulesetProfileHash(profile: ExtractionProfile, ruleset: string): string {
  const canonical = JSON.stringify([profile.prompt_version, profile.model, [...profile.kinds].sort(), ruleset]);
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Why a job ended `rejected_output` (D411), written by code beside the issues: `secret-detected` when any refused
 * entry carries it, the other intake refusals, entries held for identity only, more entries than the hard limit,
 * an output the checks refused twice. Only `secret-detected` depends on the ruleset, so only it is queued again.
 */
export const REJECT_CODES = ["secret-detected", "intake-refused", "identity-held", "over-hard-limit", "invalid-output"] as const;
export const RejectCode = z.enum(REJECT_CODES);
export type RejectCode = z.infer<typeof RejectCode>;

export const ProfileHash = z.string().regex(/^[0-9a-f]{64}$/);
export const JobId = z.string().regex(/^[a-z][a-z0-9-]{1,39}-j\d{4,}$/);

/** A row of `extraction_job`, unique per `(source_id, source_version, profile_hash)`. */
export const ExtractionJob = z
  .object({
    id: JobId,
    scope: ScopeName,
    source_id: z.string().min(1).max(1100),
    source_version: z.number().int().min(1),
    profile_hash: ProfileHash,
    state: JobState,
    attempts: z.number().int().min(0),
    next_attempt_at: Instant.nullable(),
    /** Set exactly on `rejected_output` (D411). */
    rejected_code: RejectCode.nullable(),
    /** The ruleset the rejection ended under; null when it is unknown (a rejection stored before D411). */
    rejected_ruleset: RulesetVersion.nullable(),
    created_at: Instant,
  })
  .strict()
  .refine((j) => (j.state === "rejected_output") === (j.rejected_code !== null), { path: ["rejected_code"], error: "set exactly on rejected_output" })
  .refine((j) => j.rejected_ruleset === null || j.rejected_code !== null, { path: ["rejected_ruleset"], error: "only beside a code" });
export type ExtractionJob = z.infer<typeof ExtractionJob>;

const PackEntry = z
  .object({
    ref: EntryRef,
    kind: EntryKind,
    statement: z.string().min(1).max(500),
    said_at: Instant,
  })
  .strict();

const Participant = z
  .object({
    /** What `NewEntity.participant` names; code keeps the sightings behind it. */
    n: z.number().int().min(1),
    name: z.string().min(1).max(200),
    /** Null: not resolved; the model may name a new entity for them. */
    entity: EntityRef.nullable(),
  })
  .strict();

/**
 * The longest label a pack carries as speaker or sender: the bound of a stored sender (`source-schemas.ts`, 500), so
 * every stored mail fits a pack; an empty one is null (`labelOf`).
 */
export const PACK_LABEL_MAX_CHARS = 500;
/** Segments of mail text a `mail_context` carries at most (D436). */
export const MAIL_CONTEXT_MAX_SEGMENTS = 100;

const PackSegment = z
  .object({
    n: z.number().int().min(1),
    speaker: z.string().min(1).max(PACK_LABEL_MAX_CHARS).nullable(),
    text: z.string().min(1).max(10_000),
    /**
     * Set on a segment read from a mail's attachment (D414), whose speaker is null. Context for the prompt only:
     * where a quote stands, the server reads from the stored version, never from this field.
     */
    attachment: z
      .object({
        n: z.number().int().min(1),
        filename: z.string().min(1).max(500),
        origin: z.enum(["text-layer", "ocr"]),
        part: z.number().int().min(1),
      })
      .strict()
      .optional(),
  })
  .strict();

/** The pack of one window; a short source has one window, and a quote is checked inside its window. */
export const ContextPack = z
  .object({
    scope: ScopeName,
    source: z
      .object({
        id: z.string().min(1).max(1100),
        version: z.number().int().min(1),
        kind: z.string().min(1).max(32),
        title: z.string().min(1).max(500).nullable(),
        occurred_at: Instant,
      })
      .strict(),
    window: z
      .object({ index: z.number().int().min(1), count: z.number().int().min(1), first: z.number().int().min(1), last: z.number().int().min(1) })
      .strict(),
    segments: z.array(PackSegment).min(1),
    /**
     * In a window of a mail attachment only (D436): the sender and the first segments of the mail text, up to
     * `MAIL_CONTEXT_MAX_CHARS`. Orientation, never content: they are extracted in their own windows, and an entry
     * citing one is `segment-outside-window`.
     */
    mail_context: z
      .object({
        sender: z.string().min(1).max(PACK_LABEL_MAX_CHARS).nullable(),
        segments: z.array(z.object({ n: z.number().int().min(1), text: z.string().min(1).max(10_000) }).strict()).max(MAIL_CONTEXT_MAX_SEGMENTS),
      })
      .strict()
      .optional(),
    participants: z.array(Participant).max(100),
    /** Up to `MAX_CANDIDATES` entries from search a+b: what may be superseded, corroborated or answered. */
    candidates: z.array(PackEntry).max(MAX_CANDIDATES),
    /** From version 2 on: the entries of this source and the changed segments. */
    previous: z
      .object({ entries: z.array(PackEntry).max(MAX_ENTRIES_HARD), changed_segments: z.array(z.number().int().min(1)) })
      .strict()
      .nullable(),
    trait_keys: z.array(TraitKey).max(500),
    /** The entity types of `graph.entity_types`: a new entity of another type cannot be created. A case written before them gets the defaults. */
    entity_types: z.array(EntityType).min(1).max(100).default([...DEFAULT_ENTITY_TYPES]),
    kinds: z.array(EntryKind).min(1),
    /** The day that "by Friday" is counted from. */
    today: Day,
  })
  .strict()
  .refine((p) => p.window.index <= p.window.count, { error: "window index beyond count", path: ["window"] })
  .refine((p) => new Set(p.participants.map((participant) => participant.n)).size === p.participants.length, {
    error: "participant numbers are unique",
    path: ["participants"],
  });
export type ContextPack = z.infer<typeof ContextPack>;

/** Every `new:<n>` in the entity fields of an entry; free text may read like a handle and is none. */
function handlesIn(entry: ExtractedEntry): string[] {
  const details = (entry.details ?? {}) as Record<string, unknown>;
  const values = DETAIL_ENTITY_FIELDS[entry.kind].flatMap((field) => details[field]);
  return values.filter((value): value is string => NewEntityHandle.safeParse(value).success);
}

/** The messages of the handle checks `ExtractionResult` runs over the whole result. */
export const HANDLE_MESSAGES = { duplicate: "handle-duplicate", undeclared: "handle-undeclared" } as const;

/** What a model returns: a list, or explicitly nothing. Silence is no result. */
export const ExtractionResult = z.discriminatedUnion("nothing_found", [
  z.object({ nothing_found: z.literal(true) }).strict(),
  z
    .object({
      nothing_found: z.literal(false),
      entries: z.array(ExtractedEntry).min(1).max(MAX_ENTRIES_HARD),
      new_entities: z.array(NewEntity).max(MAX_ENTRIES_HARD),
    })
    .strict()
    .superRefine((result, ctx) => {
      const declared = result.new_entities.map((entity) => entity.handle);
      if (new Set(declared).size !== declared.length) ctx.addIssue({ code: "custom", path: ["new_entities"], message: HANDLE_MESSAGES.duplicate });
      const known = new Set(declared);
      result.entries.forEach((entry, i) => {
        for (const handle of handlesIn(entry)) {
          if (!known.has(handle)) ctx.addIssue({ code: "custom", path: ["entries", i, "details"], message: HANDLE_MESSAGES.undeclared });
        }
      });
    }),
]);
export type ExtractionResult = z.infer<typeof ExtractionResult>;

/** How long a judge that failed or ran out of budget is retried before a person gets the item. */
export const JUDGE_RETRY_WINDOW_HOURS = 24;
/** Below this an agreeing relation verdict counts as none: a link needs a clear yes to be adopted. */
export const RELATION_MIN_CONFIDENCE = 0.8;

/** How far a cited quote carries the statement (docs/memory.md, "Quote support"). */
export const QuoteSupportVerdict = z.discriminatedUnion("support", [
  z.object({ support: z.literal("supported"), confidence: z.number().min(0).max(1) }).strict(),
  z.object({ support: z.literal("partial"), confidence: z.number().min(0).max(1) }).strict(),
  z.object({ support: z.literal("unsupported"), confidence: z.number().min(0).max(1) }).strict(),
  /** Switched off for the scope, attachment text, which never goes to JEV, or the judge failed. */
  z.object({ support: z.literal("not-judged"), reason: z.enum(["off", "attachment", "failed", "budget"]) }).strict(),
]);
export type QuoteSupportVerdict = z.infer<typeof QuoteSupportVerdict>;

/**
 * The whole effect a verdict may have. A judge of foreign text can be pushed by that text, so it may
 * only hold a proposal back: `person` is the mandatory exception `quote-support`. There is deliberately
 * no value that confirms, deletes or excludes; autonomy comes from the approval modes, not from here.
 * A judge that was on and gave no answer waits for a retry and only then holds: an empty budget must
 * neither switch the check off nor send everything to a person. Attachment text goes to a person, whether
 * the use is on or off (D414). `waitedHours` counts from the first try.
 */
export function quoteSupportEffect(verdict: QuoteSupportVerdict, waitedHours = 0): "none" | "wait" | "person" {
  if (verdict.support === "supported") return "none";
  if (verdict.support !== "not-judged") return "person";
  if (verdict.reason === "off") return "none";
  if (verdict.reason === "attachment") return "person";
  return waitedHours < JUDGE_RETRY_WINDOW_HOURS ? "wait" : "person";
}

/** Whether the two ends of a proposed link stand in the relation its type claims. */
export const RelationVerdict = z.discriminatedUnion("relation", [
  z.object({ relation: z.literal("agrees"), confidence: z.number().min(0).max(1) }).strict(),
  z.object({ relation: z.literal("disagrees"), confidence: z.number().min(0).max(1) }).strict(),
  z.object({ relation: z.literal("not-judged"), reason: z.enum(["off", "failed", "budget"]) }).strict(),
]);
export type RelationVerdict = z.infer<typeof RelationVerdict>;

/**
 * What a verdict does to a link that passed every deterministic check. `adoptable` only lets the
 * approval mode decide, it adopts nothing itself, and it is the one place where a verdict lifts a
 * person's check: the operator's decision of 2026-11-06. So it takes a clear yes; a weak yes or no
 * verdict, also where the use is off, is `person`: the exception `relation-support`. The caller asks
 * only for a link whose ends are confirmed and which passed every deterministic check.
 */
export function linkRelationEffect(verdict: RelationVerdict, waitedHours = 0): "adoptable" | "wait" | "person" {
  if (verdict.relation === "agrees") return verdict.confidence >= RELATION_MIN_CONFIDENCE ? "adoptable" : "person";
  if (verdict.relation === "disagrees") return "person";
  if (verdict.reason === "off") return "person";
  return waitedHours < JUDGE_RETRY_WINDOW_HOURS ? "wait" : "person";
}

/** The server renders the prompt, so both runners send the same frame around the same foreign text. */
export const RenderedPrompt = z.object({ system: z.string().min(1), user: z.string().min(1) }).strict();
export type RenderedPrompt = z.infer<typeof RenderedPrompt>;

/** `POST /v1/extraction/jobs/claim`, right `extract`. */
export const ClaimRequest = z
  .object({
    runner: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
    scopes: z.array(ScopeName).min(1).max(20),
    limit: z.number().int().min(1).max(10).default(1),
  })
  .strict();
export type ClaimRequest = z.infer<typeof ClaimRequest>;

const LeaseToken = z.string().min(16).max(128);

/**
 * How a usage counts against `max_tokens` and `max_tokens_per_job` (D449): cache reads and writes at their price over
 * the input price, as `listCostUsd` books them; uncached input and output count one each. The server sets it from the
 * price, so runner and server count on one yardstick.
 */
export const Charge = z
  .object({
    cache_read: z.number().min(0),
    cache_write: z.number().min(0),
    /** What a call charges for its input over the estimate of it (D450): `inputTokens` by this factor before a call. */
    input_factor: z.number().min(1),
  })
  .strict();
export type Charge = z.infer<typeof Charge>;

export const ClaimedJob = z
  .object({
    job: JobId,
    lease: LeaseToken,
    lease_until: Instant,
    /** Upper bound over all windows of this job, on the yardstick of `charge`. */
    max_tokens: z.number().int().min(1),
    charge: Charge,
    model: z.string().min(1).max(100),
    windows: z.array(z.object({ pack: ContextPack, prompt: RenderedPrompt }).strict()).min(1).max(200),
    /** JSON Schema of `ExtractionResult`, for a model API that enforces one. */
    output_schema: z.record(z.string(), z.unknown()),
  })
  .strict();
export type ClaimedJob = z.infer<typeof ClaimedJob>;

export const ClaimResponse = z.object({ jobs: z.array(ClaimedJob).max(10) }).strict();
export type ClaimResponse = z.infer<typeof ClaimResponse>;

/**
 * Cost is null on a subscription: the server then books the configured or the list price against the monthly cap (Q15).
 * `input_tokens` is all input the model read, cache reads and writes included; the two cache fields say how much
 * of it was which, so the list cost books them at their own rates.
 */
export const Usage = z
  .object({
    input_tokens: z.number().int().min(0),
    output_tokens: z.number().int().min(0),
    cache_read_input_tokens: z.number().int().min(0).optional(),
    cache_creation_input_tokens: z.number().int().min(0).optional(),
    cost_usd: z.number().min(0).nullable(),
  })
  .strict()
  .refine((u) => (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) <= u.input_tokens, {
    error: "cached input is part of input_tokens",
    path: ["input_tokens"],
  });
export type Usage = z.infer<typeof Usage>;

/**
 * One window of a result: the model's `output`, or `not_called: "token-limit"` for a window the runner did not call
 * because the rest of `max_tokens` could not carry its input (D436). An empty output is an output, and an invalid one.
 */
export const ResultWindow = z.union([
  z.object({ index: z.number().int().min(1), output: z.unknown() }).strict(),
  z.object({ index: z.number().int().min(1), not_called: z.literal(TOKEN_LIMIT) }).strict(),
]);
export type ResultWindow = z.infer<typeof ResultWindow>;

/** `POST /v1/extraction/jobs/:id/result`; `windows` holds one entry per window of the claim. */
export const ResultRequest = z
  .object({
    lease: LeaseToken,
    windows: z.array(ResultWindow).min(1).max(200),
    usage: Usage,
  })
  .strict()
  .refine((r) => new Set(r.windows.map((w) => w.index)).size === r.windows.length, {
    error: "a window is delivered once",
    path: ["windows"],
  });
export type ResultRequest = z.infer<typeof ResultRequest>;

export const ResultResponse = z
  .object({
    outcome: ExtractionOutcome,
    /** Only with `rejected_output` left to retry: the remedy for the second attempt. */
    /**
     * `windows` (D436): the windows whose output was refused; a runner calls only those again with the remedy and
     * delivers the outputs it holds for the others. A runner that calls every window again stays correct.
     */
    retry: z
      .object({ remedy: z.string().min(1).max(4000), lease_until: Instant, windows: z.array(z.number().int().min(1)).min(1).max(200) })
      .strict()
      .nullable(),
  })
  .strict();
export type ResultResponse = z.infer<typeof ResultResponse>;

export const EXTRACTION_ERRORS = ["job-not-found", "lease-expired", "lease-mismatch", "windows-incomplete"] as const;
export type ExtractionError = (typeof EXTRACTION_ERRORS)[number];

/**
 * What one call may spend and must answer. `schema` is the JSON Schema of `ExtractionResult` from the
 * claim (`output_schema`): the prompt names a schema, so a model that never receives it guesses the shape.
 * A model API with tighter schema limits may send an equivalent form instead (`src/extraction/api-form.ts`).
 */
export interface ModelLimits {
  maxTokens: number;
  schema: Record<string, unknown>;
  signal?: AbortSignal;
}

/** A model behind a runner: no tools by construction, the interface has none to pass. */
export interface ExtractionModel {
  complete(prompt: RenderedPrompt, limits: ModelLimits): Promise<{ text: string; usage: Usage }>;
}

/** Both runners do exactly this; the server checks their results alike. */
export interface ExtractionRunner {
  /** Claims, runs and delivers up to `limit` jobs; returns how many it delivered. */
  tick(limit: number): Promise<number>;
}
