import { z } from "zod";
import { checkConnectors, type ConnectorsConfig } from "./connectors.js";
import { IdentityConfig } from "./identity.js";
import { ENTRY_KINDS, KindsConfig } from "./kinds.js";
import { priceOf } from "./prices.js";

export { ConnectorConfig, ConnectorsConfig, HANDOFF_FIELDS, checkConnectors } from "./connectors.js";
export type { HandoffConnectorConfig, IngestConnectorConfig, LinkConnectorConfig } from "./connectors.js";
export { FREEMAIL_DOMAINS, IdentityConfig, ROLE_LOCAL_PARTS, isFreemailDomain, isRoleAddress } from "./identity.js";
export { ENTRY_KINDS, KindsConfig, recheckDaysOf } from "./kinds.js";
export { BATCH_PRICE_FACTOR, listCostUsd, maxCostUsd, priceOf, reservationsUsd } from "./prices.js";
export type { EntryKindName } from "./kinds.js";

const DEFAULT_EXTRACTION_USD_MONTH = 10;

/** The kinds of source an extraction job can belong to: `source.kind` but `manual`, which gets no job. */
export const EXTRACTION_SOURCE_KINDS = ["jamie", "mail", "chat", "notion"] as const;
export type ExtractionSourceKind = (typeof EXTRACTION_SOURCE_KINDS)[number];
export type TokensPerKind = Readonly<Record<ExtractionSourceKind, number>>;
const JobTokens = z.number().int().min(1000).max(2_000_000);
const TraitKey = z.string().regex(/^[a-z][a-z0-9_.]{1,63}$/);
const UsdMonth = z.number().min(0).max(10_000);

/**
 * Key `memory.extraction` (docs/memory.md §2). Off until an operator switches it on; `external` is the
 * subscription runner of decision 2 of 2026-11-06, `internal` the API runner kept as an option.
 */
export const ExtractionConfig = z
  .object({
    enabled: z.boolean().default(false),
    runner: z.enum(["external", "internal"]).default("external"),
    /** Must be in a scope's `providers_allowed`, or the job ends as `skipped(provider-not-allowed)`. */
    provider: z.enum(["anthropic", "openai", "local"]).default("anthropic"),
    /** Part of `profile_hash`, so also required for a runner that picks no model of its own. */
    model: z.string().min(1).max(100).optional(),
    /** Its own prefix for the same reason as `connectors`: no secret of the service reaches a provider. */
    api_key_env: z.string().regex(/^GROUNDNOTE_EXTRACTION_[A-Z0-9_]{1,64}$/).optional(),
    /**
     * USD per million tokens. The internal runner needs it for every API call; for the subscription runner,
     * which reports no cost, the server books usage at this price, else at the model's list price (Q15).
     * Cache rates left out are the model's list rates, else the input price (`priceOf`).
     */
    price: z
      .object({
        input_usd_per_mtok: z.number().min(0).max(1000),
        output_usd_per_mtok: z.number().min(0).max(1000),
        cache_read_usd_per_mtok: z.number().min(0).max(1000).optional(),
        cache_write_usd_per_mtok: z.number().min(0).max(1000).optional(),
      })
      .strict()
      .optional(),
    kinds: z
      .array(z.enum(ENTRY_KINDS))
      .min(1)
      .refine((kinds) => new Set(kinds).size === kinds.length, { message: "kinds must be unique" })
      .default([...ENTRY_KINDS]),
    /**
     * Input, cached input included, and output of every model call of one job, per kind of source; a number holds
     * for every kind. jamie 400 000: practice test 3, Q14 (100 000 ended 13 of 22 meetings, the largest took
     * 235 000). mail 100 000: M1 in docs/practice-findings.md (about 8 600 per mail measured; about 22 000 per call
     * with 40 000 characters of attachments, about 45 000 with the retry: 100 000 is twice that and more). chat
     * and notion 400 000, the limit so far, not measured.
     */
    max_tokens_per_job: z
      .union([
        JobTokens.transform((n): TokensPerKind => ({ jamie: n, mail: n, chat: n, notion: n })),
        z
          .object({ jamie: JobTokens.default(400_000), mail: JobTokens.default(100_000), chat: JobTokens.default(400_000), notion: JobTokens.default(400_000) })
          .strict(),
      ])
      .prefault({}),
    claim_seconds: z.number().int().min(60).max(3600).default(900),
  })
  .strict()
  .refine((e) => !e.enabled || e.model !== undefined, { message: "extraction-needs-model", path: ["model"] })
  .refine((e) => !e.enabled || e.model === undefined || priceOf(e) !== undefined, {
    message: "extraction-needs-price",
    path: ["price"],
  })
  .refine((e) => !e.enabled || e.runner === "external" || e.api_key_env !== undefined, {
    message: "extraction-internal-needs-key",
    path: ["api_key_env"],
  })
  .refine((e) => !e.enabled || e.runner === "external" || e.price !== undefined, {
    message: "extraction-internal-needs-price",
    path: ["price"],
  });
export type ExtractionConfig = z.infer<typeof ExtractionConfig>;

/**
 * What beyond reranking may go to JEV. Each use sends other data to a US service, so each is switched
 * per scope, needs the scope's reranker and is off by default: `support` sends quote windows, `relation`
 * unconfirmed proposals. Attachments never go.
 */
export const JEV_USES = ["support", "relation"] as const;
export type JevUse = (typeof JEV_USES)[number];
const JEV_PROVIDER = "typesafe";

const ScopeMemory = z
  .object({
    budgets: z.object({ extraction_usd_month: UsdMonth.optional() }).strict().prefault({}),
    jev_uses: z.array(z.enum(JEV_USES)).max(JEV_USES.length).default([]),
    /** The vocabulary of `key` for facts and traits in this scope. */
    trait_keys: z.array(TraitKey).max(500).default([]),
    /**
     * Backfill and re-extraction of this scope over the Message Batches API at half the price (D415). Off by default:
     * a batch is not eligible for zero data retention and the provider keeps it until the delete after collecting, at
     * most 29 days. Fresh versions always take the single claim of either runner; the batch runner runs in the service
     * with the key `memory.extraction.api_key_env` names, whichever runner takes them. Needs that key and `provider: anthropic`.
     */
    extraction_batch: z.boolean().default(false),
  })
  .strict();

/** Key `memory.output`; the thresholds come from the real measurement of 2026-11-06 and will move. */
const OutputConfig = z
  .object({
    relevance_conversation: z.number().min(0).max(1).default(0.3),
    relevance_proactive: z.number().min(0).max(1).default(0.5),
  })
  .strict();

/** Key `memory` of `groundnote.json`; every key has a default, so a phase 1 config stays valid. */
export const MemoryConfig = z
  .object({
    kinds: KindsConfig.prefault({}),
    extraction: ExtractionConfig.prefault({}),
    budgets: z.object({ extraction_usd_month: UsdMonth.default(DEFAULT_EXTRACTION_USD_MONTH) }).strict().prefault({}),
    scopes: z.record(z.string(), ScopeMemory).default({}),
    identity: IdentityConfig.prefault({}),
    knowledge_page: z
      .object({
        summary: z.boolean().default(false),
        section_limit: z.number().int().min(1).max(200).default(20),
      })
      .strict()
      .prefault({}),
    output: OutputConfig.prefault({}),
  })
  .strict();
export type MemoryConfig = z.infer<typeof MemoryConfig>;

interface MemoryOwner {
  scopes: readonly { name: string; providers_allowed: readonly string[]; reranker: boolean }[];
  memory: MemoryConfig;
  connectors: ConnectorsConfig;
}

/** Runs as `superRefine` on the whole config, which alone knows the scope list. */
export function checkMemory(config: MemoryOwner, ctx: z.RefinementCtx): void {
  const known = new Map(config.scopes.map((s) => [s.name, s]));
  for (const [scope, settings] of Object.entries(config.memory.scopes)) {
    const path = ["memory", "scopes", scope];
    const owner = known.get(scope);
    if (owner === undefined) ctx.addIssue({ code: "custom", path, message: "memory-scope-unknown" });
    else if (settings.jev_uses.length > 0 && !(owner.reranker && owner.providers_allowed.includes(JEV_PROVIDER))) {
      ctx.addIssue({ code: "custom", path: [...path, "jev_uses"], message: "memory-jev-needs-reranker" });
    }
    if (settings.extraction_batch && config.memory.extraction.provider !== "anthropic") {
      ctx.addIssue({ code: "custom", path: [...path, "extraction_batch"], message: "extraction-batch-needs-anthropic" });
    }
    if (settings.extraction_batch && config.memory.extraction.api_key_env === undefined) {
      ctx.addIssue({ code: "custom", path: [...path, "extraction_batch"], message: "extraction-batch-needs-key" });
    }
  }
  checkConnectors(config.connectors, config.scopes, ctx);
}

export function extractionBudgetUsd(memory: MemoryConfig, scope: string): number {
  return memory.scopes[scope]?.budgets.extraction_usd_month ?? memory.budgets.extraction_usd_month;
}

/** Whether backfill and re-extraction of `scope` go on the `batch` lane (D415); off unless the scope switches it on. */
export function extractionBatchOn(memory: MemoryConfig, scope: string): boolean {
  return memory.scopes[scope]?.extraction_batch ?? false;
}

export function jevAllowed(memory: MemoryConfig, scope: string, use: JevUse): boolean {
  return memory.scopes[scope]?.jev_uses.includes(use) ?? false;
}

export function traitKeysOf(memory: MemoryConfig, scope: string): readonly string[] {
  return memory.scopes[scope]?.trait_keys ?? [];
}
