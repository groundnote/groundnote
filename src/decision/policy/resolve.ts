import type { EffectivePolicy, MandatoryException, Mode, SensitiveClass, TrustGround } from "../../config/approval.js";
import { Reason } from "../../domain/proposals.js";
import { DUE_PATTERN, type Classification } from "./classify.js";

/** What a trust ground answered (`src/trust/grounds.ts`): it holds, or the first id that failed. */
export type GroundAnswer = { holds: true; ground: TrustGround } | { holds: false; basis: string };

/**
 * §5.5: the outward reason of each mandatory exception. `injection` is `review`, so nothing about
 * the detector leaves the approval channel; `access` is `review` too, so the class stays there
 * (D91); `secret` is refused before (422) and `large-subtree` is structure only, so neither
 * reaches a proposal's classification.
 */
const EXCEPTION_REASON: Readonly<Record<MandatoryException, Reason | null>> = {
  payment: "payment",
  secret: null,
  contradiction: "contradiction",
  "external-sensitive": "external-sensitive",
  injection: "review",
  "unchecked-quote": "unchecked-quote",
  uncertain: "uncertain",
  access: "review",
  "large-subtree": null,
  volume: "volume",
  "quality-gate": "quality-gate",
  "quote-support": "quote-support",
  "one-off": "one-off",
};

export interface Resolution {
  outcome: "auto" | "review";
  /** Outward, §5.5 order, without duplicates; `[]` for `auto`. */
  reasons: Reason[];
  /** Stored `classification.basis` (§2). */
  basis: string;
  mode: Mode;
  /** The ground the adoption rests on (`classification.trust`, architecture.md §17.5); only with `auto`. */
  trust?: TrustGround;
  /** The first failing id of each enabled ground (`classification.trust_bases`); absent where none was asked. */
  trustBases?: string[];
}

const ordered = (found: ReadonlySet<Reason>): Reason[] => Reason.options.filter((r) => found.has(r));

/**
 * Whether the proposal has an open conflict (architecture.md §17.2 c1–c3, `more_conflicts` included), read only where
 * row 2b is reached.
 */
export type ConflictQuestion = () => boolean;

/** For a caller that reads no conflict: a source refresh of an adopted rule (feeders.md §13.1 step 3a) and its pre-check. */
export const NO_CONFLICT_READ: ConflictQuestion = () => false;

/** Whether the scope's sample brake is engaged (D458), read only where row 4b is reached. */
export type BrakeQuestion = () => boolean;

/**
 * For a caller that adopts nothing: a source refresh keeping an adopted rule (feeders.md §13.1 step 3a, which reads no
 * limit either) or demoting one for an exception it found itself.
 */
export const NO_BRAKE_READ: BrakeQuestion = () => false;

/**
 * §2, first match wins: mandatory exception, a trust ground that holds (architecture.md §17.5), an open conflict, mode
 * `manual`, a touched sensitive class set to `review`, a commitment with a due date, the engaged sample brake, the daily
 * limit, else `auto`. The
 * secret (row 1) is refused by intake before. `ground` is null where no ground was asked (the ground is off for the
 * scope, or the caller does not evaluate grounds).
 */
export function resolve(
  classification: Classification,
  policy: EffectivePolicy,
  dailyLimitReached: boolean,
  ground: GroundAnswer | null,
  openConflict: ConflictQuestion,
  brakeEngaged: BrakeQuestion,
): Resolution {
  const resolved = resolveRows(classification, policy, dailyLimitReached, ground, openConflict, brakeEngaged);
  if (ground === null || ground.holds) return resolved;
  return { ...resolved, trustBases: [ground.basis] };
}

function resolveRows(
  classification: Classification,
  policy: EffectivePolicy,
  dailyLimitReached: boolean,
  ground: GroundAnswer | null,
  openConflict: ConflictQuestion,
  brakeEngaged: BrakeQuestion,
): Resolution {
  const { mode } = policy;
  const sensitive = classification.classes.filter((c): c is SensitiveClass => c !== "payment");
  const reviewed = sensitive.filter((c) => policy.classes[c] === "review");
  const byMode = mode === "manual" || reviewed.length > 0;

  const first = classification.exceptions[0];
  if (first !== undefined) {
    const reasons = new Set<Reason>();
    for (const e of classification.exceptions) {
      const reason = EXCEPTION_REASON[e];
      if (reason !== null) reasons.add(reason);
    }
    if (byMode) reasons.add("mode");
    if (reasons.size === 0) throw new Error(`exception ${first} has no outward reason`);
    return { outcome: "review", reasons: ordered(reasons), basis: `exception:${first}`, mode };
  }
  if (ground?.holds === true) {
    // The daily limit holds for a ground too (§17.5); `trust` is written only with the adoption.
    if (dailyLimitReached) return { outcome: "review", reasons: ["daily-limit"], basis: "daily-limit", mode };
    return { outcome: "auto", reasons: [], basis: `trust-${ground.ground}`, mode, trust: ground.ground };
  }
  // Contradictions always go to a person (E-008 item 4), also one the classification did not name (#404, row 2b).
  if (openConflict()) return { outcome: "review", reasons: ["contradiction"], basis: "open-conflict", mode };
  if (mode === "manual") return { outcome: "review", reasons: ["mode"], basis: "mode-manual", mode };
  const firstReviewed = reviewed[0];
  if (firstReviewed !== undefined) return { outcome: "review", reasons: ["mode"], basis: `class-review:${firstReviewed}`, mode };
  if (classification.patterns.includes(DUE_PATTERN)) return { outcome: "review", reasons: ["mode"], basis: "mode-hold:due", mode };
  // Row 4b (D458): only an adoption by mode or class is braked; a trust ground answered above, a hold never lifts here.
  if (brakeEngaged()) return { outcome: "review", reasons: ["mode"], basis: "sample-brake", mode };
  if (dailyLimitReached) return { outcome: "review", reasons: ["daily-limit"], basis: "daily-limit", mode };
  if (mode === "autonomous") return { outcome: "auto", reasons: [], basis: "mode-autonomous", mode };
  return { outcome: "auto", reasons: [], basis: sensitive.length === 0 ? "classified-no-sensitive" : `class-auto:${sensitive.join(",")}`, mode };
}
