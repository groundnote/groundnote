import { z } from "zod";
import { ScopeName } from "../domain/schemas.js";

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
