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
    /** Per reason a proposal stays: the ground's first failing basis id, or the resolution's basis. */
    held: z.record(z.string(), z.number().int().positive()),
    /** More open proposals than one run reads: run it again. */
    more: z.boolean(),
  })
  .strict();
export type TrustRerunAnswer = z.infer<typeof TrustRerunAnswer>;
