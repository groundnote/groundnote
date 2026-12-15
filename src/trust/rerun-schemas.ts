import { z } from "zod";
import { REJUDGE_HALTS } from "../domain/quote-rejudge.js";
import { RuleRef, ScopeName } from "../domain/schemas.js";
import { STANDING_HITS, STANDING_HOLDS } from "./standing-discard.js";

const Count = z.number().int().nonnegative();
const Some = z.number().int().positive();

/**
 * Why a held duplicate is out of the measurement's duplicates (D481): what its head is, and the first reason; `unchecked`
 * where `SAME_HEADS` left a head unread or `HEAD_CLASSIFICATIONS_PER_PROPOSAL` one unclassified and no other was fit. The bound
 * `SIMILAR_CANDIDATES` is no reason here, it counts in `truncated`. `same|other-exception`, `same|pair` and
 * `same|kept-original` are the standing policy's own (D480): only `same` is what it discards. `predecessor-ask`: a person
 * asked about, or dismissed an ask of, a proposal this one took the place of (`proposal_replaced`, P-10575).
 */
export const DUPLICATE_EXCLUSIONS = [
  "none|conflict-pattern", "none|no-original", "none|unread",
  "same|commitment-due", "same|person-ask", "same|predecessor-ask", "same|open-conflict", "same|other-exception", "same|pair", "same|foreign-original", "same|held-original", "same|kept-original", "same|unchecked",
  "similar|commitment-due", "similar|person-ask", "similar|predecessor-ask", "similar|open-conflict", "similar|foreign-original", "similar|held-original", "similar|unchecked",
] as const;
export type DuplicateExclusion = (typeof DUPLICATE_EXCLUSIONS)[number];

/**
 * Why a proposal with `volume` is out of `volume.first` and `volume.any` (D481, D480): a person's say, a debt, a
 * replacement, rejections behind it, or a source whose extraction yield up to the proposal stays within the bound
 * (`extraction-under-bound`, P-10643).
 */
export const VOLUME_EXCLUSIONS = ["commitment-due", "person-ask", "predecessor-ask", "supersedes", "kept-original", "extraction-under-bound"] as const;
export type VolumeExclusion = (typeof VOLUME_EXCLUSIONS)[number];

/** The counters of `held_duplicates` (D481); numbers under fixed keys only. */
export const HeldDuplicates = z
  .object({
    same: z.object({ confirmed: Count, open: Count }).strict(),
    similar: z.object({ confirmed: Count, open: Count }).strict(),
    excluded: z.partialRecord(z.enum(DUPLICATE_EXCLUSIONS), Some),
    /** Held duplicates without an equal head whose search for a similar one had more heads than it reads; counted above too. */
    truncated: Count,
    volume: z.object({ first: Count, any: Count, excluded: z.partialRecord(z.enum(VOLUME_EXCLUSIONS), Some) }).strict(),
    union: z.object({ same_or_volume_first: Count, same_or_volume_any: Count, duplicate_or_volume_first: Count, duplicate_or_volume_any: Count }).strict(),
  })
  .strict();
export type HeldDuplicates = z.infer<typeof HeldDuplicates>;

/** The answer of the trust follow-up (architecture.md §17.5, `POST /ops/trust/:scope/rerun`, `groundnote trust rerun`). */
export const TrustRerunAnswer = z
  .object({
    scope: ScopeName,
    /** The grounds switched on in the scope; none means nothing was read. */
    grounds: z.array(z.string()),
    examined: z.number().int().nonnegative(),
    /** Refs of the versions a ground adopted. */
    adopted: z.array(z.string()),
    /** Per reason a proposal stays: the first failing basis id of each ground asked, or the resolution's basis; one proposal may count under two, so the sum may exceed `examined`. */
    held: z.record(z.string(), z.number().int().positive()),
    /** More open proposals than one run reads: the `after` of the next run, else null. */
    next_after: z.number().int().positive().nullable(),
  })
  .strict();
export type TrustRerunAnswer = z.infer<typeof TrustRerunAnswer>;

/** The body of `POST /ops/trust/:scope/rerun`: where to start, in `rule.seq`; 0 or absent starts at the first proposal. */
export const TrustRerunRequest = z.object({ after: z.number().int().nonnegative().default(0) }).strict();

/** The body of `POST /ops/approval/:scope/rerun` (approval-modes.md §2, third exception, D455). */
export const ApprovalRerunRequest = z.object({ after: z.number().int().nonnegative().default(0), dry_run: z.boolean().default(false) }).strict();

/** The rule of §5.3b that makes a text raise `digit-run` (D474), as `DIGIT_RUN_TRIGGERS` of src/decision/policy/digits.ts names it. */
export const DigitRunTrigger = z.enum(["run10", "window16", "country", "words"]);

/**
 * A key of `held_digit_runs.by_field` (D474): the place and a field name of the scan (`statement`, `reading.applies_when`,
 * `details.rationale_quote`, `attachment`, `speaker-label` …), never free text.
 */
export const DigitRunField = z.string().max(64).regex(/^[PNS]\|[a-z][a-z._-]*$/);

/** The answer of the approval rerun (`POST /ops/approval/:scope/rerun`, `groundnote approval rerun`). */
export const ApprovalRerunAnswer = z
  .object({
    scope: ScopeName,
    /** The scope's effective mode: `manual` adopts by a trust ground only. */
    mode: z.enum(["autonomous", "classified", "manual"]),
    /** The `approval_rerun` row of the run; null for a dry run, which stores nothing. */
    run: z.number().int().positive().nullable(),
    dry_run: z.boolean(),
    examined: z.number().int().nonnegative(),
    /** Refs of the versions the run adopted, by a ground or by mode (a dry run: would adopt). */
    adopted: z.array(RuleRef),
    /** Per stored basis of the adoptions: `trust-operator-self`, `mode-autonomous` … */
    adopted_by: z.record(z.string(), z.number().int().positive()),
    /** Per basis of the resolution a proposal stays with (`exception:payment`, `open-conflict`, `mode-hold:due` …). */
    held: z.record(z.string(), z.number().int().positive()),
    /**
     * Per mandatory exception, the held proposals whose classification under the current ruleset raises it (D464): every
     * exception of a proposal counts, so one proposal may count under several. Computed by the run, never stored.
     */
    held_exceptions: z.record(z.string(), z.number().int().positive()),
    /** Held proposals whose current classification raises no exception (held by mode, a class, a conflict, a dismissal …). */
    held_without_exception: z.number().int().nonnegative(),
    /** Per pattern id of the current classification (`digit-run`, `foreign-letter`, `due@P`, `<id>@S` …), the held proposals that raise it. */
    held_patterns: z.record(z.string(), z.number().int().positive()),
    /**
     * Per site of a text doubt the current classification raises, the held proposals with it (D466): the script doubts as
     * `<doubt>|U+XXXX|<script>|<source kind>|<P|N|S>` for Latin, Common, Inherited and the look-alike scripts, beyond 200
     * code points a page as `<doubt>|other|<source kind>|<place>`, any other script as `<doubt>|<script>|<source kind>|<place>`;
     * `digit-run` as `digit-run|<source kind>|<P|N|S>|<window>`; sites that cannot be read as `<doubt>|<source kind>|unread`.
     * Code points, script names and counts only, never text.
     */
    held_doubt_sites: z.record(z.string(), z.number().int().positive()),
    /**
     * Per combination of mandatory exceptions, the held proposals whose current classification raises exactly it (D474):
     * the ids sorted and joined by `+` (`external-sensitive+uncertain`, `uncertain`); one key a proposal, none without an
     * exception (`held_without_exception`).
     */
    held_exception_sets: z.record(z.string(), z.number().int().positive()),
    /**
     * Per rule of §5.3b and per field, the held proposals with `digit-run` whose texts raise it there (D474): `by_trigger`
     * per rule, `by_field` per `<P|N|S>|<field>` (`P|quote`, `N|near`, `N|title`, `S|attachment` …); each key once a
     * proposal, so one proposal may count under several. Field names and counts only, never text.
     */
    held_digit_runs: z
      .object({
        by_trigger: z.partialRecord(DigitRunTrigger, z.number().int().positive()),
        by_field: z.record(DigitRunField, z.number().int().positive()),
      })
      .strict(),
    /**
     * The r18 candidate of D474, measured and never applied: of the held proposals with `digit-run` whose sites were read,
     * `would_free` those whose texts would raise it no more, and of these `would_leave_no_exception` those left without any
     * mandatory exception (`uncertain` only for `digit-run`).
     */
    digit_run_shadow: z.object({ would_free: z.number().int().nonnegative(), would_leave_no_exception: z.number().int().nonnegative() }).strict(),
    /**
     * The held duplicates and `volume`, measured and never applied (D481). A held proposal whose current patterns name
     * `contra-duplicate` counts once: under `same` (kind, key, wording, relations, expiry, `applies_when` and details equal) or
     * `similar`, by what its original is (a confirmed rule, or an older open proposal), or under `excluded` with the first
     * reason. `volume.first` and `volume.any`: `volume` as the first exception, or among them. `union` counts each
     * proposal of either once; `duplicate` is `same` or `similar`.
     */
    held_duplicates: HeldDuplicates,
    /**
     * D480, a real run: per hit, the held proposals the standing discard policy rejected. They count in no `held*` counter
     * above; those count what stays held.
     */
    discarded: z.partialRecord(z.enum(STANDING_HITS), z.number().int().positive()),
    /** D480, a dry run under an active policy: per hit, what the real run would reject (limit and attester read as there). */
    would_discard: z.partialRecord(z.enum(STANDING_HITS), z.number().int().positive()),
    /**
     * D480, without an active policy, measured in a dry and a real run alike: per hit, what an attestation naming both would
     * reject, a proposal matching both under `duplicate`; without the daily limit and the attester. Still counted as held.
     */
    would_discard_unattested: z.partialRecord(z.enum(STANDING_HITS), z.number().int().positive()),
    /** D480: matches the policy left held, per reason: the scope's daily limit, an inactive attester, a trigger's refusal. */
    discard_held: z.partialRecord(z.enum(STANDING_HOLDS), z.number().int().positive()),
    /** More open proposals than one run reads: the `after` of the next run, else null. */
    next_after: z.number().int().positive().nullable(),
  })
  .strict();
export type ApprovalRerunAnswer = z.infer<typeof ApprovalRerunAnswer>;

/** The body of `POST /ops/approval/:scope/rejudge` (D470): where to start, in `rule.seq`, and whether to call the judge at all. */
export const ApprovalRejudgeRequest = z.object({ after: z.number().int().nonnegative().default(0), dry_run: z.boolean().default(false) }).strict();

/** Why a rejudge stopped before the end of its page (D470); a halt is never silent. */
export const RejudgeHalted = z.enum(REJUDGE_HALTS);

/** Per answer a proposal keeps `quote-support` with: the judge's verdict, an attachment (D414) or a source version that changed meanwhile. */
export const RejudgeHeld = z.enum(["partial", "unsupported", "attachment", "failed", "budget", "version-changed"]);

/** The answer of the approval rejudge (`POST /ops/approval/:scope/rejudge`, `groundnote approval rejudge`, D470). */
export const ApprovalRejudgeAnswer = z
  .object({
    scope: ScopeName,
    /** The `quote_rejudge_run` row of the run; null for a dry run, which calls no judge and stores nothing. */
    run: z.number().int().positive().nullable(),
    dry_run: z.boolean(),
    /** Open proposals of the extraction with the kept `quote-support` and no final answer for their current versions the page read. */
    examined: z.number().int().nonnegative(),
    /**
     * Open proposals of the scope held for `quote-support` that another grant than the extraction proposed (an agent): the
     * live judge read the source for them where the agent could, the rejudge never asks for them, a person decides (S1).
     */
    skipped_not_extraction: z.number().int().nonnegative(),
    /** Proposals of the page that a decision, an erasure, a wait or a new version took out of the selection before their call. */
    left_selection: z.number().int().nonnegative(),
    /** Judge calls of this run (0 in a dry run). */
    judged: z.number().int().nonnegative(),
    /** Refs whose `quote-support` the new `supported` lifts; a later `approval rerun` may adopt them, the rejudge adopts nothing. */
    supported: z.array(RuleRef),
    held: z.partialRecord(RejudgeHeld, z.number().int().positive()),
    /** The window each examined proposal gets (a dry run counts what a real run would send): context, the quote alone, an attachment. */
    windows: z.object({ context: z.number().int().nonnegative(), quote: z.number().int().nonnegative(), attachment: z.number().int().nonnegative() }).strict(),
    /** Input tokens of the asks (`estimatedInputTokens` of each body) and their price at the judge model's rate: what a dry run expects, what a real run sent. */
    estimate: z.object({ calls: z.number().int().nonnegative(), input_tokens: z.number().int().nonnegative(), usd: z.number().nonnegative() }).strict(),
    /** Judge calls of the rejudge in this scope today (UTC), this run's included, against `daily_limit`. */
    judged_today: z.number().int().nonnegative(),
    daily_limit: z.number().int().positive(),
    /** What the grant `service:quote-support` spent of its monthly cap; the rejudge halts at one half, the rest is the live judge's. */
    budget_share: z.number().nonnegative(),
    halted: RejudgeHalted.nullable(),
    /** Proposals of the page left unread because of the halt. */
    skipped: z.number().int().nonnegative(),
    /** The `--after` of the next run, else null: after a halt the last proposal read (null when none was), after a full page its last. */
    next_after: z.number().int().positive().nullable(),
  })
  .strict();
export type ApprovalRejudgeAnswer = z.infer<typeof ApprovalRejudgeAnswer>;

/** The body of `POST /ops/approval/:scope/brake/release` (D458): an active person grant with `decide` and the reason. */
export const BrakeReleaseRequest = z.object({ as: z.email(), reason: z.string().trim().min(1).max(1000) }).strict();

/** The answer of a release of the sample brake (`groundnote approval brake release`). */
export const BrakeReleaseAnswer = z
  .object({ scope: ScopeName, released_at: z.iso.datetime(), judged: z.number().int().nonnegative(), wrong: z.number().int().nonnegative() })
  .strict();
export type BrakeReleaseAnswer = z.infer<typeof BrakeReleaseAnswer>;
