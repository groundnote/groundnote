import { z } from "zod";
import { JOB_STATES } from "../contracts/extraction.js";

/** Answers of the two ops routes the integration registers; the CLI reads them through these alone. */
export const ExtractionStatus = z
  .object({
    scope: z.string(),
    enabled: z.boolean(),
    profile_hash: z.string().nullable(),
    states: z.partialRecord(z.enum(JOB_STATES), z.number().int().min(0)),
    overdue: z.number().int().min(0),
    over_volume: z.number().int().min(0),
    /** Failed jobs of the current profile by error code. */
    failed: z.record(z.string().max(200), z.number().int().min(0)),
    spent_usd_month: z.number().min(0),
    cap_usd_month: z.number().min(0),
    /** The limit in force; a `token-limit:<n>` failure names the one it ran into. */
    max_tokens_per_job: z.number().int().min(1),
  })
  .strict();
export type ExtractionStatus = z.infer<typeof ExtractionStatus>;

export const BackfillAnswer = z.object({ scope: z.string(), created: z.number().int().min(0) }).strict();
export type BackfillAnswer = z.infer<typeof BackfillAnswer>;
