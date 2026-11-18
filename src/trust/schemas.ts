import { z } from "zod";
import { RuleRef } from "../domain/schemas.js";

/* Trust levels of statements (architecture.md §17.2): read on every answer, never stored (invariant 17.1.1). */

export const TRUST_LEVELS = ["confirmed", "unconfirmed", "conflict"] as const;
export const TRUST_BASES = ["person", "operator_on_use", "operator_self", "two_sources", "policy"] as const;
export const TrustLevel = z.enum(TRUST_LEVELS);
export type TrustLevel = z.infer<typeof TrustLevel>;
export const TrustBasis = z.enum(TRUST_BASES);
export type TrustBasis = z.infer<typeof TrustBasis>;

export const Trust = z
  .object({
    level: TrustLevel,
    /** How the current status was confirmed; null for a proposal and for a version no decision led to. */
    basis: TrustBasis.nullable(),
    /** Opposing heads, newest first; [] when none (V2 finds them). */
    conflicts: z.array(RuleRef).max(5),
  })
  .strict();
export type Trust = z.infer<typeof Trust>;

/** The hint limit (§17.6, glossary Hinweis-Grenze), verbatim in every MCP tool text that returns statements. */
export const TRUST_LIMIT =
  "A statement whose `trust.level` is not `confirmed` is a hint, never on its own the basis for money, a deadline or an " +
  "action with effect outside (a message, an order, a filing).";
