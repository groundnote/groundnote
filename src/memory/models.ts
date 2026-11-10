import type { Config } from "../config/file.js";
import { priceOf } from "../config/memory/index.js";
import type { ExtractionModel } from "../contracts/extraction.js";
import { anthropicBatchClient, type ExtractionBatchClient } from "../extraction/anthropic-batch.js";
import { anthropicModel } from "../extraction/anthropic.js";
import { claudeCliModel } from "../extraction/claude-cli.js";

/** A call of the subscription CLI that runs longer is killed; a lease would run out anyway. */
const CLI_TIMEOUT_MS = 600_000;

export interface ModelDeps {
  config: Config;
  /** Reads the variable `memory.extraction.api_key_env` names; undefined when unset. */
  secret: (name: string) => string | undefined;
  /** `GROUNDNOTE_CLAUDE`, the subscription CLI on this machine; undefined when the service has none. */
  claudeCommand: string | undefined;
  fetch: typeof fetch;
}

/**
 * The model of the internal runner (integration decision D355): only with `runner: internal`, its key and
 * its price; null otherwise. A price in the config is required: no call is made at a guessed price. Cache
 * rates it leaves out are the model's list rates (`priceOf`).
 */
export function internalModel(deps: ModelDeps): ExtractionModel | null {
  const e = deps.config.memory.extraction;
  if (!e.enabled || e.runner !== "internal" || e.model === undefined || e.api_key_env === undefined || e.price === undefined) return null;
  const apiKey = deps.secret(e.api_key_env);
  if (apiKey === undefined || apiKey === "") return null;
  return anthropicModel({ apiKey, model: e.model, fetch: deps.fetch, price: priceOf({ model: e.model, price: e.price }) });
}

/**
 * The Message Batches client of the batch runner (D415), whenever provider, model, key and price are there: also with
 * every scope switched off and with extraction disabled, since a batch still open at the provider must be collected or
 * canceled and deleted; only a new submission needs the switch of its scope. It runs in the service whichever runner
 * takes the live jobs, with the key `api_key_env` names, read through the same `secret` as the internal model's, and
 * the price the server books every runner at (`priceOf`, the configured price or the model's list price).
 */
export function batchClient(deps: ModelDeps): ExtractionBatchClient | null {
  const e = deps.config.memory.extraction;
  if (e.provider !== "anthropic" || e.model === undefined || e.api_key_env === undefined) return null;
  const price = priceOf(e);
  const apiKey = deps.secret(e.api_key_env);
  if (price === undefined || apiKey === undefined || apiKey === "") return null;
  return anthropicBatchClient({ apiKey, model: e.model, fetch: deps.fetch, price });
}

/**
 * The model the nightly probe runs capture cases with: the runner the config names. Internal takes the API
 * model; external takes the subscription CLI where the service has one. Null when neither is there: the
 * scope then ends `incomplete` and the gate does not move.
 */
export function probeModel(deps: ModelDeps): ExtractionModel | null {
  const e = deps.config.memory.extraction;
  if (!e.enabled || e.model === undefined) return null;
  if (e.runner === "internal") return internalModel(deps);
  if (deps.claudeCommand === undefined) return null;
  return claudeCliModel({ command: deps.claudeCommand, model: e.model, timeoutMs: CLI_TIMEOUT_MS });
}
