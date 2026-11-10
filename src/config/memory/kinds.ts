import { z } from "zod";

/**
 * The eight entry kinds (docs/memory.md §3). A leaf on purpose: `config/file.ts` imports this file
 * and `domain/schemas.ts` imports `config/file.ts`, so importing either from here would be a cycle.
 */
export const ENTRY_KINDS = ["rule", "note", "fact", "resolution", "commitment", "question", "trait", "event"] as const;
export type EntryKindName = (typeof ENTRY_KINDS)[number];

const RecheckDays = z.number().int().min(1).max(3650);
const everyDays = (fallback: number) =>
  z
    .object({ recheck_days: RecheckDays.default(fallback).meta({ description: "Days after which an entry of this kind is due for a recheck." }) })
    .strict()
    .prefault({});
/** Time never makes these stale (docs/memory.md §3), so the key cannot switch a recheck on. */
const neverStale = () =>
  z
    .object({ recheck_days: z.null().default(null).meta({ description: "Always `null`: time never makes this kind stale." }) })
    .strict()
    .prefault({});

/** Key `memory.kinds`. A rule without a value keeps following the older `recheck_after_days` (D279). */
export const KindsConfig = z
  .object({
    rule: z
      .object({
        recheck_days: RecheckDays.optional().meta({ description: "Days after which a rule is due for a recheck; unset follows `recheck_after_days`." }),
      })
      .strict()
      .prefault({})
      .meta({ description: "Rules." }),
    note: everyDays(90).meta({ description: "Notes." }),
    fact: everyDays(365).meta({ description: "Facts." }),
    resolution: neverStale().meta({ description: "Resolutions; never stale." }),
    commitment: everyDays(30).meta({ description: "Commitments." }),
    question: everyDays(30).meta({ description: "Open questions." }),
    trait: everyDays(365).meta({ description: "Traits." }),
    event: neverStale().meta({ description: "Events; never stale." }),
  })
  .strict();
export type KindsConfig = z.infer<typeof KindsConfig>;

/** Days until a recheck is due, or null for a kind that time does not touch. */
export function recheckDaysOf(kinds: KindsConfig, kind: EntryKindName, recheckAfterDays: number): number | null {
  if (kind === "rule") return kinds.rule.recheck_days ?? recheckAfterDays;
  return kinds[kind].recheck_days;
}
