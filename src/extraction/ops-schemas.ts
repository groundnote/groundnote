import { EXTRACTION_SOURCE_KINDS } from "../config/memory/index.js";
import { z } from "zod";
import { JOB_STATES } from "../contracts/extraction.js";

/** Answers of the two ops routes the integration registers, and the backfill's body; the CLI reads them through these alone. */
export const ExtractionStatus = z
  .object({
    scope: z.string(),
    enabled: z.boolean(),
    profile_hash: z.string().nullable(),
    states: z.partialRecord(z.enum(JOB_STATES), z.number().int().min(0)),
    overdue: z.number().int().min(0),
    /** Versions an older profile extracted, without and with a result of the current one: a re-extraction in progress warns, only a stalled one is overdue. */
    reextraction: z.object({ open: z.number().int().min(0), done: z.number().int().min(0) }).strict(),
    /** The Message Batches of the scope (D415): open ones and the oldest of them, read but not yet deleted, lost at the provider, failing. */
    batches: z
      .object({
        open: z.number().int().min(0),
        oldest_submitted_at: z.string().nullable(),
        undeleted: z.number().int().min(0),
        lost: z.number().int().min(0),
        /** Open batches whose last steps failed, with the count in a row and the last failure's class or code. */
        failing: z.array(z.object({ id: z.string(), failures: z.number().int().min(1), last_error: z.string().max(100).nullable() }).strict()),
      })
      .strict(),
    over_volume: z.number().int().min(0),
    /** Failed jobs of the current profile by error code, and of a superseded prompt version whose version has no newer job (D476). */
    failed: z.record(z.string().max(200), z.number().int().min(0)),
    spent_usd_month: z.number().min(0),
    cap_usd_month: z.number().min(0),
    /** The largest limit in force over the kinds of source, the biggest job possible; a `token-limit:<n>` failure names the one it ran into. */
    max_tokens_per_job: z.number().int().min(1),
    /** `estimateMark` in force (D451): a `token-estimate-exhausted:<mark>` job of this very mark would run out again, any other is queued by `--cut`. */
    estimate_mark: z.number().int().min(1),
    /** The largest reservation of one job over the kinds (`reservationsUsd`); null without a price. */
    reserve_usd_job: z.number().min(0).nullable(),
    /** Per kind of source: its limit, its reservation, jobs waiting for or holding a claim (`batched` not), failed jobs of the current profile by the token limit they ran into. */
    source_kinds: z.record(
      z.enum(EXTRACTION_SOURCE_KINDS),
      z
        .object({
          max_tokens_per_job: z.number().int().min(1),
          reserve_usd_job: z.number().min(0).nullable(),
          open: z.number().int().min(0),
          token_limit: z.record(z.string().regex(/^\d{1,9}$/), z.number().int().min(0)),
          /** Failed jobs that ran out of their estimate (D451), by the mark of that estimate. */
          estimate_exhausted: z.record(z.string().regex(/^\d{1,9}$/), z.number().int().min(0)),
          /** Jobs waiting as `job-limit` (D436), by the tokens they need with one retry. */
          job_limit: z.record(z.string().regex(/^\d{1,12}$/), z.number().int().min(0)),
        })
        .strict(),
    ),
  })
  .strict();
export type ExtractionStatus = z.infer<typeof ExtractionStatus>;

/** The code of a job whose lease ran out once more after the last retry delay; `doctor` warns on it. */
export const LEASE_EXPIRED = "lease-expired";

/**
 * The body of the backfill route; `expired` also queues the jobs that ended as `failed(lease-expired)`. `cut` queues
 * only the versions a job read in part (D438) and nothing else, so it goes with no `expired`. `dry_run` counts what the
 * call would queue and keeps nothing.
 */
export const BackfillRequest = z
  .object({ expired: z.boolean().optional(), cut: z.boolean().optional(), dry_run: z.boolean().optional() })
  .strict()
  .refine((b) => !(b.cut === true && b.expired === true), { message: "cut-without-expired", path: ["expired"] });
export type BackfillRequest = z.infer<typeof BackfillRequest>;

const Count = z.number().int().min(0);

/**
 * `created` counts every job queued; `cut`, present only with the switch, the part `cut` queued, per reason, and the
 * token-limit jobs it held back because the limit of their kind is still no higher than the one they ran into.
 * `dry_run`, present only with the switch: what would be queued (all of it rolled back), the jobs a version without a
 * job of the current profile would get and the ended jobs that would run again, the tokens their claims would grant
 * by the estimate from the text, those tokens at the dearest rate of the price (`max_usd`, the bound) and what they are
 * expected to cost by the split of the estimate (`estimate_usd`, D446), both null without a price. A job over its
 * limit or over 200 windows would wait as `job-limit` and is counted apart.
 */
export const BackfillAnswer = z
  .object({
    scope: z.string(),
    created: Count,
    /** Of `created`, the open jobs a secret scan of another ruleset had rejected, also under a superseded prompt version (D411, D485); not with `cut`. */
    secret_requeued: Count.optional(),
    cut: z.object({ token_limit: Count, attachments_not_read: Count, token_limit_held: Count, estimate_exhausted: Count, estimate_exhausted_held: Count }).strict().optional(),
    dry_run: z
      .object({
        versions_without_job: Count,
        queued_again: Count,
        over_limit: Count,
        need_tokens: Count,
        max_usd: z.number().min(0).nullable(),
        estimate_usd: z.number().min(0).nullable(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type BackfillAnswer = z.infer<typeof BackfillAnswer>;
