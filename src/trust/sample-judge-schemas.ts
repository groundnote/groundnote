import { z } from "zod";

/*
 * The sample judge's contract (D479): what the model may answer about one item of the weekly sample, and what a run
 * answers its caller. `src/decision/policy/sample-judge.ts` stores it (scope 0070). The judge measures only: no answer of it reaches the brake, a decision or a retract.
 */

/** Why a statement is right: its source states it. */
export const RIGHT_REASONS = ["stated"] as const;
/** Why a statement is wrong where a passage shows it: the window says otherwise, or the statement misreads who, what or when. */
export const WRONG_WITH_EVIDENCE = ["contradicted", "misread"] as const;
/** Why the source is an advert: marketing, or a circular sent to many. */
export const ADVERT_REASONS = ["advertising", "circular"] as const;
/** Why a statement is worth nothing to keep, though its source states it. */
export const WORTHLESS_REASONS = ["snapshot", "boilerplate", "test-message", "expiring-link", "undated-current"] as const;
/** Why a judgement failed: the evidence is not in the window or the source, the answer is no valid one, or none came. */
export const FAILED_REASONS = ["evidence-unchecked", "answer-invalid", "judge-failed"] as const;

export const SAMPLE_JUDGE_VERDICTS = ["right", "wrong", "advert", "worthless", "failed"] as const;
export type SampleJudgeVerdict = (typeof SAMPLE_JUDGE_VERDICTS)[number];

/** A passage of the window, word for word, that the code looks up in the stored source; never stored itself. */
const Evidence = z.string().min(1).max(1000);

/**
 * The model's answer for one item. `advert` and a `wrong` the source speaks to name their evidence, which must stand word
 * for word in the window and the stored source version (`locateEvidence`), else the judgement is `failed` (never silently
 * `right`). `not-stated` names none: what the window does not say has no passage, so this class is the model's word alone.
 */
export const SampleJudgeAnswer = z.discriminatedUnion("verdict", [
  z.object({ verdict: z.literal("right"), reason: z.enum(RIGHT_REASONS) }).strict(),
  z.discriminatedUnion("reason", [
    z.object({ verdict: z.literal("wrong"), reason: z.enum(WRONG_WITH_EVIDENCE), evidence: Evidence }).strict(),
    z.object({ verdict: z.literal("wrong"), reason: z.literal("not-stated") }).strict(),
  ]),
  z.object({ verdict: z.literal("advert"), reason: z.enum(ADVERT_REASONS), evidence: Evidence }).strict(),
  z.object({ verdict: z.literal("worthless"), reason: z.enum(WORTHLESS_REASONS) }).strict(),
]);
export type SampleJudgeAnswer = z.infer<typeof SampleJudgeAnswer>;
/** Every reason a judgement is stored with. */
export type SampleJudgeReason = SampleJudgeAnswer["reason"] | (typeof FAILED_REASONS)[number];

/** Why a run stopped before the end of its candidates; null when it read them all. */
export const SAMPLE_JUDGE_HALTS = ["judge-off", "running", "daily-limit", "budget"] as const;
export type SampleJudgeHalt = (typeof SAMPLE_JUDGE_HALTS)[number];

/** Why an item has no judgement of this run: erased rule or source, withdrawn by the sample, a secret, attachment text (D414), no source window. */
export const SAMPLE_JUDGE_SKIPS = ["erased", "withdrawn", "secret", "attachment", "no-window"] as const;

const Count = z.number().int().nonnegative();

/** What one run of the sample judge answers; a dry run calls no judge and stores nothing. */
export const SampleJudgeRunAnswer = z
  .object({
    scope: z.string(),
    /** The id of the run's stored row; null for a dry run, while the judge is off for the scope and while another run holds it. */
    run: z.number().int().positive().nullable(),
    dry_run: z.boolean(),
    examined: Count,
    judged: Count,
    verdicts: z.object(Object.fromEntries(SAMPLE_JUDGE_VERDICTS.map((v) => [v, Count])) as Record<SampleJudgeVerdict, typeof Count>).strict(),
    skipped: z.object(Object.fromEntries(SAMPLE_JUDGE_SKIPS.map((s) => [s, Count])) as Record<(typeof SAMPLE_JUDGE_SKIPS)[number], typeof Count>).strict(),
    judged_today: Count,
    daily_limit: Count,
    /** What the grant `service:sample-judge` spent of its monthly cap, 0 to 1 and beyond; null when unknown, which halts. */
    budget_share: z.number().nonnegative().nullable(),
    halted: z.enum(SAMPLE_JUDGE_HALTS).nullable(),
    /** Items the run left unread after a halt: the next run asks them. */
    left: Count,
    /** Items of the 28 days without a judgement that used up their attempts; asked no more. */
    exhausted: Count,
  })
  .strict();
export type SampleJudgeRunAnswer = z.infer<typeof SampleJudgeRunAnswer>;
