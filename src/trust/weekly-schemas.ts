import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { Instant, RuleRef } from "../domain/schemas.js";
import { Head } from "../search/schemas.js";
import { Trust } from "./schemas.js";

/*
 * The contract of the weekly list (architecture.md §17.7), apart from `weekly.ts`, which reads the scope file: the CLI
 * parses the ops answer with it and must not reach the readers (AT6).
 */

/** The weekly list names at most this many statements (§17.7). */
export const WEEKLY_MAX = 10;

/** One statement of the weekly list: what a person reads before confirming it. */
export const WeeklyItem = z
  .object({
    ref: RuleRef,
    scope: ScopeName,
    kind: Head.shape.kind,
    trust: Trust,
    statement: z.string(),
    quote: z.string(),
    source: z.object({ kind: Head.shape.source.shape.kind, id: z.string(), link: z.string().nullable() }).strict(),
    date: Instant,
    uses: z.object({ days: z.number().int().min(1), grants: z.number().int().min(1) }).strict(),
    ask: z.object({ open: z.boolean(), asked_at: Instant.nullable() }).strict(),
    approval_url: z.string(),
  })
  .strict();
export type WeeklyItem = z.infer<typeof WeeklyItem>;

/**
 * One adoption without a person drawn for the weekly sample (D458, architecture.md §17.7): what a person reads before
 * judging it. `verdict` is read from the decisions after the draw, never stored.
 */
export const SampleItem = z
  .object({
    ref: RuleRef,
    scope: ScopeName,
    kind: Head.shape.kind,
    trust: Trust,
    statement: z.string(),
    quote: z.string(),
    source: z.object({ kind: Head.shape.source.shape.kind, id: z.string(), link: z.string().nullable() }).strict(),
    adopted_at: Instant,
    week: z.string().regex(/^\d{4}-W\d{2}$/),
    verdict: z.enum(["open", "right", "wrong", "withdrawn"]),
    approval_url: z.string(),
  })
  .strict();
export type SampleItem = z.infer<typeof SampleItem>;

/** The sample brake of one scope (row 4b): judged and wrong count the adoptions by `policy`, the grounds' wrong apart. */
export const BrakeState = z
  .object({
    scope: ScopeName,
    engaged: z.boolean(),
    judged: z.number().int().nonnegative(),
    wrong: z.number().int().nonnegative(),
    wrong_by_ground: z.number().int().nonnegative(),
  })
  .strict();
export type BrakeState = z.infer<typeof BrakeState>;

/** A discard policy of one scope (approval-modes.md §17, D465): its state and the proposals it rejected, in all and in the window. */
export const DiscardApplied = z
  .object({
    scope: ScopeName,
    id: z.number().int().positive(),
    state: z.enum(["draft", "withdrawn", "active", "revoked"]),
    applied: z.number().int().nonnegative(),
    applied_since: z.number().int().nonnegative(),
  })
  .strict();
export type DiscardApplied = z.infer<typeof DiscardApplied>;

export const WeeklyList = z
  .object({
    since: Instant,
    until: Instant,
    scopes: z.array(ScopeName),
    items: z.array(WeeklyItem).max(WEEKLY_MAX),
    // The newest sample of each scope file: at most 50 a scope, 20 scope files a call (D458).
    sample: z.array(SampleItem).max(1000),
    brakes: z.array(BrakeState),
    /** The discard policies of the scope files (D465); absent from a service before them. */
    discard_policies: z.array(DiscardApplied).optional(),
  })
  .strict();
export type WeeklyList = z.infer<typeof WeeklyList>;
