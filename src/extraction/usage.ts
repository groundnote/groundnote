import type { Usage } from "../contracts/extraction.js";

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
