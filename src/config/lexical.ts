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
        stem: z.boolean().meta({ description: "Snowball stems (German and English) as their own sub-index." }),
        decompound: z.boolean().meta({ description: "Splits German compounds and indexes the parts with the stems; needs `stem`." }),
        normalize: z.boolean().meta({ description: "Spelling variants (ae/ä, ss/ß, hyphen joins) and canonical tokens for codes, numbers and units." }),
        trigram: z.boolean().meta({ description: "Trigram sub-index for substrings of rare and unknown words." }),
        fuzzy: z.boolean().meta({ description: "Corrects typos in unknown query words against the vocabulary by edit distance." }),
        synonyms: z.boolean().meta({ description: "Synonym groups (built-in list plus `search.synonyms`) as their own sub-query." }),
        validity: z.boolean().meta({ description: "Ranks current and newer versions higher and superseded ones lower." }),
        keyterms: z.boolean().meta({ description: "Takes only key terms from long texts (rarity, codes, nouns, no mail boilerplate)." }),
        prf: z.boolean().meta({ description: "Pseudo-relevance feedback: expands the query with characteristic terms of the first top hits." }),
      })
      .partial()
      .strict()
      .prefault({})
      .meta({ description: "Switches of the measures of stage a; an unset switch takes the built-in value." }),
    field_weights: z
      .tuple([Weight, Weight, Weight, Weight])
      .optional()
      .meta({ description: "bm25 weights of the columns keywords, statement, relations and quote, in this order." }),
    fusion: z.enum(["score", "rrf"]).optional().meta({ description: "How the rankings of the sub-indexes are combined: by score or by reciprocal rank fusion." }),
    rrf_k: z.number().int().min(1).max(1000).optional().meta({ description: "Constant k of reciprocal rank fusion; used with `fusion: \"rrf\"`." }),
    sub_weights: z
      .object({
        word: Weight.meta({ description: "Fusion weight of the whole words sub-query." }),
        stem: Weight.meta({ description: "Fusion weight of the stems sub-query." }),
        tri: Weight.meta({ description: "Fusion weight of the trigrams sub-query." }),
        fuzzy: Weight.meta({ description: "Fusion weight of the typo corrections sub-query." }),
        syn: Weight.meta({ description: "Fusion weight of the synonyms sub-query." }),
        prf: Weight.meta({ description: "Fusion weight of the pseudo-relevance feedback sub-query." }),
      })
      .partial()
      .strict()
      .prefault({})
      .meta({ description: "Weight of each sub-query in the fusion; an unset weight takes the built-in value." }),
    max_key_terms: z.number().int().min(1).max(12).optional().meta({ description: "Terms kept from a long query text when `keyterms` is on." }),
    long_text_tokens: z.number().int().min(1).max(10_000).optional().meta({ description: "Token count above which a query text counts as long for `keyterms`." }),
    max_fuzzy_terms: z.number().int().min(0).max(12).optional().meta({
      description: "Query words checked for typos per search; each check costs a vocabulary scan.",
    }),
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
