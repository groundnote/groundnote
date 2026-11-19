import { inputFactorOf } from "./estimate.js";
import { priceOf, type TokenPrice } from "../config/memory/prices.js";
import type { Charge, Usage } from "../contracts/extraction.js";

/**
 * The charge of a price (D449): cache reads and writes over the input rate. A rate the price lacks is taken as
 * `listCostUsd` books it, reads at the input rate and writes at twice of it, so the charge is never below the cost.
 * Without a price, or with a free input that leaves no rate to relate to, every token counts in full, as before D449.
 * The input factor is the runner's (D450).
 */
export function chargeOf(extraction: { model?: string | undefined; price?: TokenPrice | undefined; runner: "external" | "internal" }): Charge {
  const price = priceOf(extraction);
  const input_factor = inputFactorOf(extraction.runner);
  const input = price?.input_usd_per_mtok ?? 0;
  if (price === undefined || input === 0) return { cache_read: 1, cache_write: 1, input_factor };
  return { cache_read: (price.cache_read_usd_per_mtok ?? input) / input, cache_write: (price.cache_write_usd_per_mtok ?? 2 * input) / input, input_factor };
}

/**
 * What a usage counts against a job's grant and its `max_tokens_per_job` (D449). `input_tokens` holds the cache reads
 * and writes (`Usage`); counting them in full made the subscription runner, whose `claude -p` reads every prompt back
 * from the cache, spend a grant at the rate of uncached input although a read costs a tenth of it.
 */
export function chargedTokens(usage: Pick<Usage, "input_tokens" | "output_tokens" | "cache_read_input_tokens" | "cache_creation_input_tokens">, charge: Charge): number {
  const read = usage.cache_read_input_tokens ?? 0;
  const write = usage.cache_creation_input_tokens ?? 0;
  return Math.ceil(usage.input_tokens - read - write + usage.output_tokens + read * charge.cache_read + write * charge.cache_write);
}

/** Absent on both sides stays absent: a model that reports no cache split delivers none. */
function addSplit(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
}

/** The sum of two usages, of the windows of one job or of the lines of one batch. */
export function addUsage(a: Usage, b: Usage): Usage {
  const read = addSplit(a.cache_read_input_tokens, b.cache_read_input_tokens);
  const creation = addSplit(a.cache_creation_input_tokens, b.cache_creation_input_tokens);
  return {
    input_tokens: a.input_tokens + b.input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    ...(read === undefined ? {} : { cache_read_input_tokens: read }),
    ...(creation === undefined ? {} : { cache_creation_input_tokens: creation }),
    cost_usd: a.cost_usd === null && b.cost_usd === null ? null : (a.cost_usd ?? 0) + (b.cost_usd ?? 0),
  };
}
