import { z } from "zod";
import { resolveOptions, type LexicalOptions } from "../search/lexical/options.js";

const Weight = z.number().min(0).max(10);

/**
 * `search.lexical` of `groundnote.json` (architecture section 3): the switches and weights of the
 * lexical stage a. Every key is optional; missing keys take the module defaults of
 * `src/search/lexical/options.ts`. Pool size (200) and term cap (12) are contract values, not keys.
 */
export const LexicalConfig = z
  .object({
    features: z
      .object({
        stem: z.boolean(),
        decompound: z.boolean(),
        normalize: z.boolean(),
        trigram: z.boolean(),
        fuzzy: z.boolean(),
        synonyms: z.boolean(),
        validity: z.boolean(),
        keyterms: z.boolean(),
        prf: z.boolean(),
      })
      .partial()
      .strict()
      .prefault({}),
    field_weights: z.tuple([Weight, Weight, Weight, Weight]).optional(),
    fusion: z.enum(["score", "rrf"]).optional(),
    rrf_k: z.number().int().min(1).max(1000).optional(),
    sub_weights: z
      .object({ word: Weight, stem: Weight, tri: Weight, fuzzy: Weight, syn: Weight, prf: Weight })
      .partial()
      .strict()
      .prefault({}),
    max_key_terms: z.number().int().min(1).max(12).optional(),
    long_text_tokens: z.number().int().min(1).max(10_000).optional(),
    max_fuzzy_terms: z.number().int().min(0).max(12).optional(),
  })
  .strict();
export type LexicalConfig = z.infer<typeof LexicalConfig>;

type LexicalPartial = NonNullable<Parameters<typeof resolveOptions>[0]>;

/** The module options for one instance: `search.lexical` plus `search.synonyms` and `search.languages`. */
export function lexicalOptions(
  config: LexicalConfig,
  synonyms: readonly (readonly string[])[],
  languages: readonly ("de" | "en")[],
): LexicalOptions {
  const partial: LexicalPartial = { synonyms, languages };
  const features: LexicalPartial["features"] = {};
  for (const [name, on] of Object.entries(config.features)) {
    if (on !== undefined) features[name as keyof typeof config.features] = on;
  }
  partial.features = features;
  const subWeights: NonNullable<LexicalPartial["subWeights"]> = {};
  for (const [name, weight] of Object.entries(config.sub_weights)) {
    if (weight !== undefined) subWeights[name as keyof typeof config.sub_weights] = weight;
  }
  partial.subWeights = subWeights;
  if (config.field_weights !== undefined) partial.fieldWeights = config.field_weights;
  if (config.fusion !== undefined) partial.fusion = config.fusion;
  if (config.rrf_k !== undefined) partial.rrfK = config.rrf_k;
  if (config.max_key_terms !== undefined) partial.maxKeyTerms = config.max_key_terms;
  if (config.long_text_tokens !== undefined) partial.longTextTokens = config.long_text_tokens;
  if (config.max_fuzzy_terms !== undefined) partial.maxFuzzyTerms = config.max_fuzzy_terms;
  return resolveOptions(partial);
}
