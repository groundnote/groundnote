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

export const WeeklyList = z
  .object({ since: Instant, until: Instant, scopes: z.array(ScopeName), items: z.array(WeeklyItem).max(WEEKLY_MAX) })
  .strict();
export type WeeklyList = z.infer<typeof WeeklyList>;
