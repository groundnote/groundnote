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
  /** Absent: cache reads are booked at the input price, which never books them too low. */
  cache_read_usd_per_mtok?: number | undefined;
  /** Writes of the 5-minute cache; absent: booked at twice the input price, the rate of the one-hour cache, never too low. */
  cache_write_usd_per_mtok?: number | undefined;
}

export const LIST_PRICES: Readonly<Record<string, TokenPrice>> = {
  "claude-fable-5-1": { input_usd_per_mtok: 10, output_usd_per_mtok: 50, cache_read_usd_per_mtok: 0.25, cache_write_usd_per_mtok: 12.5 },
  "claude-opus-5-5": { input_usd_per_mtok: 4, output_usd_per_mtok: 20, cache_read_usd_per_mtok: 0.2, cache_write_usd_per_mtok: 5 },
  "claude-sonnet-5-5": { input_usd_per_mtok: 2, output_usd_per_mtok: 10, cache_read_usd_per_mtok: 0.2, cache_write_usd_per_mtok: 2.5 },
};

/** The configured price, else the list price of the model; undefined when neither is known. */
export function priceOf(extraction: { model?: string | undefined; price: TokenPrice }): TokenPrice;
export function priceOf(extraction: { model?: string | undefined; price?: TokenPrice | undefined }): TokenPrice | undefined;
export function priceOf(extraction: { model?: string | undefined; price?: TokenPrice | undefined }): TokenPrice | undefined {
  if (extraction.price !== undefined) return withListCacheRates(extraction.price, extraction.model);
  return extraction.model === undefined ? undefined : LIST_PRICES[extraction.model];
}

/**
 * A configured price takes the cache rates it lacks from the model's list price, so a price set without them
 * books cache reads and writes at the model's rates; a model not in the table leaves them absent.
 */
function withListCacheRates(price: TokenPrice, model: string | undefined): TokenPrice {
  const list = model === undefined ? undefined : LIST_PRICES[model];
  return {
    ...price,
    cache_read_usd_per_mtok: price.cache_read_usd_per_mtok ?? list?.cache_read_usd_per_mtok,
    cache_write_usd_per_mtok: price.cache_write_usd_per_mtok ?? list?.cache_write_usd_per_mtok,
  };
}

/**
 * The most `tokens` can be booked at by `listCostUsd`: every token at the dearest rate, since a job's token
 * limit does not say how many of them are output or cache writes. The claim reserves this much per job.
 */
export function maxCostUsd(tokens: number, price: TokenPrice): number {
  const rates = [
    price.input_usd_per_mtok,
    price.output_usd_per_mtok,
    price.cache_read_usd_per_mtok ?? price.input_usd_per_mtok,
    price.cache_write_usd_per_mtok ?? 2 * price.input_usd_per_mtok,
  ];
  return (tokens * Math.max(...rates)) / 1_000_000;
}

/** What a claim reserves of the monthly cap per kind of source: its `max_tokens_per_job` at `maxCostUsd`; undefined without a price. */
export function reservationsUsd<K extends string>(extraction: {
  model?: string | undefined;
  price?: TokenPrice | undefined;
  max_tokens_per_job: Readonly<Record<K, number>>;
}): Record<K, number> | undefined {
  const price = priceOf(extraction);
  if (price === undefined) return undefined;
  return Object.fromEntries(Object.entries<number>(extraction.max_tokens_per_job).map(([kind, tokens]) => [kind, maxCostUsd(tokens, price)])) as Record<K, number>;
}

/**
 * The list cost of a usage. `input_tokens` holds cache reads and writes too (`Usage`), so they are taken out
 * of it and booked at their own rates; a usage without the split books all input at the input price. A rate the
 * price lacks never books below list cost: reads at the input price (list: at most a tenth of it), writes at twice the input
 * price (list: 1.25× for the 5-minute cache, 2× for the one-hour cache). A `batch` usage is booked at
 * `BATCH_PRICE_FACTOR` of all four rates.
 */
export function listCostUsd(
  usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | undefined; cache_creation_input_tokens?: number | undefined },
  price: TokenPrice,
  mode: PriceMode = "standard",
): number {
  const read = usage.cache_read_input_tokens ?? 0;
  const write = usage.cache_creation_input_tokens ?? 0;
  return (
    (mode === "batch" ? BATCH_PRICE_FACTOR : 1) *
    ((usage.input_tokens - read - write) * price.input_usd_per_mtok +
      read * (price.cache_read_usd_per_mtok ?? price.input_usd_per_mtok) +
      write * (price.cache_write_usd_per_mtok ?? 2 * price.input_usd_per_mtok) +
      usage.output_tokens * price.output_usd_per_mtok) /
    1_000_000
  );
}

/** How a call was sent: one by one over the Messages API, or within a Message Batch. */
export type PriceMode = "standard" | "batch";

/**
 * The Message Batches API halves input and output, and the cache multipliers stack with it, so cache reads and
 * writes cost half as well (platform.claude.com, `about-claude/pricing` "Batch processing" and "Prompt caching",
 * retrieved 2026-11-09). It applies to a configured `memory.extraction.price` too, which states the standard rates.
 */
export const BATCH_PRICE_FACTOR = 0.5;
