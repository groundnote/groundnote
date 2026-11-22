import { z } from "zod";
import { RuleRef, ScopeName } from "../domain/schemas.js";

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
    /** More open proposals than one run reads: the `after` of the next run, else null. */
    next_after: z.number().int().positive().nullable(),
  })
  .strict();
export type ApprovalRerunAnswer = z.infer<typeof ApprovalRerunAnswer>;

/** The body of `POST /ops/approval/:scope/brake/release` (D458): an active person grant with `decide` and the reason. */
export const BrakeReleaseRequest = z.object({ as: z.email(), reason: z.string().trim().min(1).max(1000) }).strict();

/** The answer of a release of the sample brake (`groundnote approval brake release`). */
export const BrakeReleaseAnswer = z
  .object({ scope: ScopeName, released_at: z.iso.datetime(), judged: z.number().int().nonnegative(), wrong: z.number().int().nonnegative() })
  .strict();
export type BrakeReleaseAnswer = z.infer<typeof BrakeReleaseAnswer>;
