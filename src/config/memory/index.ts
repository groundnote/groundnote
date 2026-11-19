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
    enabled: z.boolean().default(false).meta({ description: "`true` turns new source versions into extraction jobs; needs `model`." }),
    runner: z.enum(["external", "internal"]).default("external").meta({
      description: "`external`: a runner program outside the service claims the jobs (subscription runner); `internal`: the service calls the provider's API itself.",
    }),
    provider: z.enum(["anthropic", "openai", "local"]).default("anthropic").meta({
      description: "Provider the extraction sends sources to; must be in a scope's `providers_allowed`, else the job ends as `skipped(provider-not-allowed)`.",
    }),
    /** Part of `profile_hash`, so also required for a runner that picks no model of its own. */
    model: z.string().min(1).max(100).optional().meta({ description: "Model id of the extraction; required once extraction is on." }),
    /** Its own prefix for the same reason as `connectors`: no secret of the service reaches a provider. */
    api_key_env: z
      .string()
      .regex(/^GROUNDNOTE_EXTRACTION_[A-Z0-9_]{1,64}$/)
      .optional()
      .meta({ description: "Name of the environment variable that holds the provider API key; required for the internal runner and for batch extraction." }),
    /**
     * The internal runner needs it for every API call; for the subscription runner, which reports no cost, the server
     * books usage at this price, else at the model's list price (Q15). Cache rates left out are the model's list rates,
     * else the input price for reads and twice the input price for writes (`priceOf`, `listCostUsd`).
     */
    price: z
      .object({
        input_usd_per_mtok: z.number().min(0).max(1000).meta({ description: "USD per million input tokens." }),
        output_usd_per_mtok: z.number().min(0).max(1000).meta({ description: "USD per million output tokens." }),
        cache_read_usd_per_mtok: z.number().min(0).max(1000).optional().meta({
          description: "USD per million cached input tokens read; default: the model's list rate, else the input price.",
        }),
        cache_write_usd_per_mtok: z.number().min(0).max(1000).optional().meta({
          description: "USD per million input tokens written to the cache; default: the model's list rate, else twice the input price.",
        }),
      })
      .strict()
      .optional()
      .meta({
        description:
          "Price the usage is booked at against the monthly cap; required for the internal runner and for a model without a built-in list price.",
      }),
    kinds: z
      .array(z.enum(ENTRY_KINDS))
      .min(1)
      .refine((kinds) => new Set(kinds).size === kinds.length, { message: "kinds must be unique" })
      .default([...ENTRY_KINDS])
      .meta({ description: "Entry kinds the extraction may propose; unique." }),
    /**
     * jamie 400 000: practice test 3, Q14 (100 000 ended 13 of 22 meetings, the largest took 235 000). mail 1 000 000
     * (D436, coordinator 2026-11-12): attachments are read whole, so completeness comes before the limit; a claim
     * reserves the measured need of its job, not this limit, and the monthly budgets are the brake on cost. A mail
     * above it waits as job-limit. chat and notion 400 000, the limit so far, not measured.
     */
    max_tokens_per_job: z
      .union([
        JobTokens.transform((n): TokensPerKind => ({ jamie: n, mail: n, chat: n, notion: n })),
        z
          .object({
            jamie: JobTokens.default(400_000).meta({ description: "Token limit of a job for a Jamie meeting." }),
            mail: JobTokens.default(1_000_000).meta({ description: "Token limit of a job for a mail, attachments read whole." }),
            chat: JobTokens.default(400_000).meta({ description: "Token limit of a job for a chat day." }),
            notion: JobTokens.default(400_000).meta({ description: "Token limit of a job for a Notion page." }),
          })
          .strict(),
      ])
      .prefault({})
      .meta({
        description:
          "Tokens of all model calls of one job together as charged, cache reads and writes at their price over the input price (D449), per kind of source; one number holds for every kind. A job measured above it, or over 200 windows, waits in `budget` as `job-limit` without a call and runs once the limit allows its need; `failed(token-limit:<limit>)` is only the emergency brake; a job whose whole estimated need ran out below it ends as `failed(token-estimate-exhausted:<mark>)` (D451).",
      }),
    claim_seconds: z.number().int().min(60).max(3600).default(900).meta({
      description: "Seconds a runner holds a claimed job; must cover every window of a long source, else the job fails with `lease-expired`.",
    }),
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
    budgets: z
      .object({
        extraction_usd_month: UsdMonth.optional().meta({ description: "Monthly extraction cap in USD for this scope; overrides `memory.budgets.extraction_usd_month`." }),
      })
      .strict()
      .prefault({})
      .meta({ description: "Cost caps of this scope." }),
    jev_uses: z.array(z.enum(JEV_USES)).max(JEV_USES.length).default([]).meta({
      description: "Uses beyond reranking that may send data to JEV: `support` sends quote windows, `relation` unconfirmed proposals; needs the scope's reranker.",
    }),
    trait_keys: z.array(TraitKey).max(500).default([]).meta({ description: "The vocabulary of `key` for facts and traits in this scope." }),
    /**
     * Fresh versions always take the single claim of either runner; the batch runner runs in the service with the key
     * `memory.extraction.api_key_env` names, whichever runner takes them (D415).
     */
    extraction_batch: z.boolean().default(false).meta({
      description:
        "`true` runs backfill and re-extraction of this scope over the Message Batches API at half the price; needs `memory.extraction.api_key_env` and `provider: anthropic`. Data terms: see the extraction guide.",
    }),
  })
  .strict();

/** Key `memory.output`; the thresholds come from the real measurement of 2026-11-06 and will move. */
const OutputConfig = z
  .object({
    relevance_conversation: z.number().min(0).max(1).default(0.3).meta({
      description: "Stage c score from which an answer to a person's question counts as `covered`, not `partial`.",
    }),
    relevance_proactive: z.number().min(0).max(1).default(0.5).meta({
      description: "Stage c score from which an unasked message counts as `covered`, not `partial`.",
    }),
  })
  .strict();

/** Key `memory` of `groundnote.json`; every key has a default, so a phase 1 config stays valid. */
export const MemoryConfig = z
  .object({
    kinds: KindsConfig.prefault({}).meta({ description: "Recheck interval per entry kind." }),
    extraction: ExtractionConfig.prefault({}).meta({ description: "Turning sources into proposals with a model; off until switched on." }),
    budgets: z
      .object({
        extraction_usd_month: UsdMonth.default(DEFAULT_EXTRACTION_USD_MONTH).meta({ description: "Monthly extraction cap in USD per scope, unless the scope sets its own." }),
      })
      .strict()
      .prefault({})
      .meta({ description: "Default cost caps of every scope." }),
    scopes: z.record(z.string(), ScopeMemory).default({}).meta({ description: "Memory settings per scope, keyed by a configured scope name." }),
    identity: IdentityConfig.prefault({}).meta({ description: "Additions to the built-in lists that decide what an address says about a person or an organisation." }),
    knowledge_page: z
      .object({
        summary: z.boolean().default(false).meta({ description: "`true` adds a short model-written summary with refs to an entity's knowledge page." }),
        section_limit: z.number().int().min(1).max(200).default(20).meta({ description: "Entries per section of a knowledge page." }),
      })
      .strict()
      .prefault({})
      .meta({ description: "The knowledge page of an entity." }),
    output: OutputConfig.prefault({}).meta({ description: "Relevance thresholds of answers." }),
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
