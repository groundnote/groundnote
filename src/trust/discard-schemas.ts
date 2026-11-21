import { z } from "zod";
import { ENTRY_KINDS } from "../config/memory/kinds.js";
import { SOURCE_KINDS } from "../contracts/output.js";
import { Day, RuleRef, ScopeName } from "../domain/schemas.js";

/*
 * The discard policy the person attests once (docs/approval-modes.md §17, D465, #412): the bodies and answers of the ops
 * routes and the CLI. Only ids, enums, counts, dates and hashes; no free text, no match on content.
 */

/** At most this many source ids in one policy. */
export const DISCARD_MAX_SOURCES = 200;

const SourceId = z.string().min(3).max(500).regex(/^[a-z]+:\S+$/, "a stored source id <kind>:<id>");

/** The filter of a policy: the first exception (only `volume` in v1, mandatory) and optional narrowing fields. */
export const DiscardFilter = z
  .object({
    exception: z.literal("volume"),
    source_ids: z
      .array(SourceId)
      .min(1)
      .max(DISCARD_MAX_SOURCES)
      .refine((ids) => new Set(ids).size === ids.length, "a source id is named twice")
      .nullable()
      .default(null),
    source_kind: z.enum(SOURCE_KINDS).nullable().default(null),
    proposal_kind: z.enum(ENTRY_KINDS).nullable().default(null),
    /** A zone day of the instance: only proposals whose first version was stored before its start. */
    extracted_before: Day.nullable().default(null),
    action: z.literal("reject").default("reject"),
  })
  .strict();
export type DiscardFilter = z.infer<typeof DiscardFilter>;

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const PolicyId = z.number().int().positive();

/** A policy as the ops routes, the weekly list and `doctor` show it. */
export const DiscardPolicyState = z
  .object({
    id: PolicyId,
    state: z.enum(["draft", "withdrawn", "active", "revoked"]),
    filter: DiscardFilter,
    policy_sha256: Sha256,
    drafted_at: z.iso.datetime(),
    attested_by: z.string().nullable(),
    attested_by_identity: z.string().nullable(),
    attested_at: z.iso.datetime().nullable(),
    /** The dry-run count the person saw when attesting. */
    dry_run_count: z.number().int().nonnegative().nullable(),
    /** The hash of the matched set the person saw; the policy rejects only that set (#432 S1). */
    match_sha256: Sha256.nullable(),
    revoked_at: z.iso.datetime().nullable(),
    withdrawn_at: z.iso.datetime().nullable(),
    /** Proposals the policy rejected so far. */
    applied: z.number().int().nonnegative(),
  })
  .strict();
export type DiscardPolicyState = z.infer<typeof DiscardPolicyState>;

export const DiscardPolicyList = z.object({ scope: ScopeName, policies: z.array(DiscardPolicyState) }).strict();
export type DiscardPolicyList = z.infer<typeof DiscardPolicyList>;

/** The preview of one policy (`GET /ops/approval/:scope/discard-policies/:id`): what a person attests. */
export const DiscardPolicyPreview = z
  .object({
    scope: ScopeName,
    policy: DiscardPolicyState,
    /** Open proposals the policy would reject now, under the current ruleset; the count an attestation must name. */
    dry_run_count: z.number().int().nonnegative(),
    /** The hash of the matched set (`<rule>@<version>` sorted, with the scope); an attestation must name it too. */
    match_sha256: Sha256,
    /** Per reason, the candidates it would leave alone now (`exception-changed`, `person-ask`, `commitment-due` …). */
    skipped: z.record(z.string(), z.number().int().positive()),
  })
  .strict();
export type DiscardPolicyPreview = z.infer<typeof DiscardPolicyPreview>;

/** The body of `POST /ops/approval/:scope/discard-policies/:id/attest`: the person, the hashes and the count they saw. */
export const DiscardAttestRequest = z.object({ as: z.email(), policy_sha256: Sha256, dry_run_count: z.number().int().nonnegative(), match_sha256: Sha256 }).strict();

/** The body of `POST /ops/approval/:scope/discard-policies/:id/revoke`. */
export const DiscardRevokeRequest = z.object({ as: z.email() }).strict();

/** The body of `POST /ops/approval/:scope/discard-policies/apply`. */
export const DiscardApplyRequest = z
  .object({
    after: z.number().int().nonnegative().default(0),
    dry_run: z.boolean().default(false),
    /** One policy only; `after` is the `next_after` of that policy (#432 R7). */
    policy: PolicyId.optional(),
  })
  .strict()
  .refine((r) => r.after === 0 || r.policy !== undefined, { message: "after needs policy: next_after is per policy", path: ["after"] });

/** One active policy's page of an apply. */
export const DiscardApplied = z
  .object({
    policy: PolicyId,
    /** The `discard_policy_run` row; null for a dry run or a page that stored nothing. */
    run: z.number().int().positive().nullable(),
    examined: z.number().int().nonnegative(),
    rejected: z.array(RuleRef),
    skipped: z.record(z.string(), z.number().int().positive()),
    /** Why the page stopped early: the scope's daily limit, or the attesting person's grant is no longer active. */
    stopped: z.enum(["daily-limit", "attester-inactive"]).nullable(),
    next_after: z.number().int().positive().nullable(),
  })
  .strict();
export type DiscardApplied = z.infer<typeof DiscardApplied>;

export const DiscardApplyAnswer = z.object({ scope: ScopeName, dry_run: z.boolean(), policies: z.array(DiscardApplied) }).strict();
export type DiscardApplyAnswer = z.infer<typeof DiscardApplyAnswer>;
