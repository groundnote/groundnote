/**
 * List prices in USD per million tokens of the Claude models an extraction runner is likely to use
 * (Anthropic's first-party rates as of 2026-10-06). The subscription runner reports no cost per call
 * (`cost_usd: null`), so the server books the list cost of the usage it reports against the monthly
 * cap, as stage c books the JEV price (practice test 3, Q15). `memory.extraction.price` wins over this
 * table; a model in neither is refused once extraction is on, since its cap could not hold.
 */
export interface TokenPrice {
  input_usd_per_mtok: number;
  output_usd_per_mtok: number;
}

export const LIST_PRICES: Readonly<Record<string, TokenPrice>> = {
  "claude-fable-5-1": { input_usd_per_mtok: 10, output_usd_per_mtok: 50 },
  "claude-opus-5-5": { input_usd_per_mtok: 4, output_usd_per_mtok: 20 },
  "claude-sonnet-5-5": { input_usd_per_mtok: 2, output_usd_per_mtok: 10 },
};

/** The configured price, else the list price of the model; undefined when neither is known. */
export function priceOf(extraction: { model?: string | undefined; price?: TokenPrice | undefined }): TokenPrice | undefined {
  if (extraction.price !== undefined) return extraction.price;
  return extraction.model === undefined ? undefined : LIST_PRICES[extraction.model];
}

/**
 * The list cost of a usage, all input at the input price: the subscription runner reports cache reads and
 * writes inside `input_tokens`, so reads are booked too high and writes too low (docs/memory/extraction.md).
 */
export function listCostUsd(usage: { input_tokens: number; output_tokens: number }, price: TokenPrice): number {
  return (usage.input_tokens * price.input_usd_per_mtok + usage.output_tokens * price.output_usd_per_mtok) / 1_000_000;
}
