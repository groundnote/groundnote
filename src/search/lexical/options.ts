/**
 * Switches for every measure of the lexical stage (stage a). All `false` reproduces the stage-a
 * contract of architecture section 7 (prefix variants on one unicode61 index, bm25 4/3/2/1).
 * Each switch is independent so its effect can be measured alone (see docs/search/lexical.md).
 */
export interface LexicalFeatures {
  /** Snowball stems (de + en) as their own sub-index. */
  stem: boolean;
  /** German compound splitting with linking elements, indexed with the stems. Needs `stem`. */
  decompound: boolean;
  /** Spelling variants (ae/ä, ss/ß, hyphen joins) and canonical tokens for codes, numbers, units. */
  normalize: boolean;
  /** FTS5 trigram sub-index for substrings of rare and unknown words. */
  trigram: boolean;
  /** Edit-distance correction of unknown query words against the vocabulary (typos). */
  fuzzy: boolean;
  /** Synonym groups (base list + scope list) as their own sub-query. */
  synonyms: boolean;
  /** Validity weighting: bonus for current and newer versions, penalty for superseded ones. */
  validity: boolean;
  /** Key-term extraction for long texts (IDF, codes, nouns, mail boilerplate, cap). */
  keyterms: boolean;
  /** Pseudo-relevance feedback: expand with characteristic terms of the first-pass top hits. */
  prf: boolean;
}

export type FieldWeights = readonly [keywords: number, statement: number, relations: number, quote: number];

export interface LexicalOptions {
  features: LexicalFeatures;
  /** bm25 column weights for keywords, statement, relations, quote. */
  fieldWeights: FieldWeights;
  /** bm25 weight of the reading column (context, questions, applies_when; docs/memory.md, "Reading fields"). */
  readingWeight: number;
  /** How sub-index rankings are combined. */
  fusion: "rrf" | "score";
  /** RRF constant k. */
  rrfK: number;
  /** Weight of each sub-query in the fusion. */
  subWeights: Readonly<Record<SubIndexName, number>>;
  /** Candidates returned (the contract's pool size). */
  poolSize: number;
  /** Max terms taken from a text (contract: 12). Long texts are cut to `maxKeyTerms` when keyterms is on. */
  maxTerms: number;
  maxKeyTerms: number;
  /** Token count above which a text counts as long (keyterms applies). */
  longTextTokens: number;
  /** Extra synonym groups of the scope (`search.synonyms` in groundnote.json). */
  synonyms: readonly (readonly string[])[];
  /** Stop-word languages (`search.languages` in groundnote.json). */
  languages: readonly ("de" | "en")[];
  /** Query words checked against the vocabulary for typos, per search (each check costs a scan). */
  maxFuzzyTerms: number;
}

export type SubIndexName = "word" | "stem" | "tri" | "fuzzy" | "syn" | "prf";

export const CONTRACT_FEATURES: LexicalFeatures = {
  stem: false,
  decompound: false,
  normalize: false,
  trigram: false,
  fuzzy: false,
  synonyms: false,
  validity: false,
  keyterms: false,
  prf: false,
};

export const DEFAULT_FEATURES: LexicalFeatures = {
  stem: true,
  decompound: true,
  normalize: true,
  trigram: false,
  fuzzy: true,
  synonyms: true,
  validity: true,
  keyterms: true,
  prf: false,
};

export const DEFAULT_OPTIONS: LexicalOptions = {
  features: DEFAULT_FEATURES,
  fieldWeights: [4, 3, 2, 1],
  // Reading fields are the extractor's paraphrase, written to match how people ask, and nobody
  // reviews them before search uses them. They help recall but must not outrank the reviewed
  // statement (3): 2 puts them level with the relations, above the verbatim quote (1).
  readingWeight: 2,
  fusion: "score",
  rrfK: 60,
  subWeights: { word: 1, stem: 1, tri: 0.5, fuzzy: 0.5, syn: 0.6, prf: 0.3 },
  poolSize: 200,
  maxTerms: 12,
  maxKeyTerms: 6,
  longTextTokens: 25,
  synonyms: [],
  languages: ["de", "en"],
  maxFuzzyTerms: 8,
};

export function resolveOptions(partial?: {
  features?: Partial<LexicalFeatures>;
  fieldWeights?: FieldWeights;
  readingWeight?: number;
  fusion?: LexicalOptions["fusion"];
  rrfK?: number;
  subWeights?: Partial<Record<SubIndexName, number>>;
  poolSize?: number;
  maxTerms?: number;
  maxKeyTerms?: number;
  longTextTokens?: number;
  synonyms?: readonly (readonly string[])[];
  languages?: readonly ("de" | "en")[];
  maxFuzzyTerms?: number;
}): LexicalOptions {
  return {
    ...DEFAULT_OPTIONS,
    ...partial,
    features: { ...DEFAULT_FEATURES, ...partial?.features },
    subWeights: { ...DEFAULT_OPTIONS.subWeights, ...partial?.subWeights },
  };
}
