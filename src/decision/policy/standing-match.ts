import type { Db } from "../../db/connection.js";
import type { StandingHit } from "../../trust/standing-discard.js";
import type { Classification } from "./classify.js";
import { sameOriginal, volumeExclusion, type DuplicatePage, type Head } from "./duplicate-original.js";
import { followable } from "./trust-refresh.js";

/*
 * Which held proposal the standing discard policy matches (docs/approval-modes.md §17.8, D480, E-046): read only, on the
 * one predicate of D481 (`duplicate-original.ts`), so what the dry run counts is what goes. The writer that rejects is
 * `src/decision/standing-discard.ts`, handed in by `src/main.ts` as a {@link StandingDiscard}, so this side never
 * reaches the person path (AT1b).
 */

export type StandingMatch = { hit: "duplicate"; original: string } | { hit: "volume"; original: null };

/**
 * Why a match stayed held: the scope's daily limit, the attesting person's grant no longer active, or a trigger of the
 * writing transaction refused it (the matcher and the database disagree: an original gone, a kept original, a revoked
 * policy, a person's say).
 */
export type StandingHold = "daily-limit" | "attester-inactive" | "refused";

export type StandingOutcome = { discarded: StandingHit } | { held: StandingHold } | null;

/**
 * What the approval rerun reads of one held proposal (D480): the writer's outcome under the active policy, or, without
 * one, the hit an attestation naming both would discard it by (`unattested`), so the person sees the count first.
 */
export type RerunDiscard = Exclude<StandingOutcome, null> | { unattested: StandingHit };

/** Where the discard runs: one path for every caller, each a journal value of its own. */
export type StandingVia = "intake" | "rerun" | "refresh";

/**
 * The standing policy's discard of one proposal that `resolve()` held under `classification` (the proposal's own), in the
 * caller's transaction: null where no policy is active or it does not match. Implemented by
 * `src/decision/standing-discard.ts`, wired in `src/main.ts`.
 */
export type StandingDiscard = (db: Db, row: Head, classification: Classification, page: DuplicatePage, via: StandingVia) => StandingOutcome;

/**
 * What a policy naming `hits` discards of `row`: a duplicate only where a head says the same and is a fit original
 * (`same`, never `similar`), `volume` only as the first exception (E-046) and never behind another one. Both read the
 * predicate's exclusions (a person's say, a due commitment, a proposal that replaces another, a kept original). A row
 * that left `FOLLOWED` (decided, waiting for the judge, erased) is read again here, since the predicate does not.
 */
export function standingMatch(db: Db, row: Head, classification: Classification, hits: readonly StandingHit[], page: DuplicatePage): StandingMatch | null {
  if (!followable(db, row.rule_id)) return null;
  if (hits.includes("duplicate") && classification.patterns.includes("contra-duplicate")) {
    const verdict = sameOriginal(db, row, classification, page);
    if (verdict !== null && "likeness" in verdict) return { hit: "duplicate", original: verdict.original.rule_id };
  }
  if (!hits.includes("volume") || classification.exceptions[0] !== "volume") return null;
  return volumeExclusion(db, row) === null ? { hit: "volume", original: null } : null;
}
