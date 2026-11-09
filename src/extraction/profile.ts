import type { Config } from "../config/file.js";
import { profileHash, type ExtractionProfile } from "../contracts/extraction.js";

/** Version of the rendered prompt; a change here is a change of `profile_hash` and a new job per version. */
export const PROMPT_VERSION = "p2";

/**
 * What of the config the extractor reads, and the version of the classification ruleset. The ruleset is no
 * part of `profile_hash` (D411): it stamps a rejection, selects the secret rejections a new ruleset queues
 * again and is part of the quality fingerprint. It lives in `src/decision/policy/**`, which only the proposal
 * surfaces may import (AT2c), so the composition root passes `RULESET` in (D317).
 */
export type ExtractionSettings = Pick<Config, "memory" | "scopes" | "zone" | "connectors" | "graph"> & { ruleset: string };

export function profileOf(settings: ExtractionSettings): ExtractionProfile | null {
  const extraction = settings.memory.extraction;
  if (!extraction.enabled || extraction.model === undefined) return null;
  return { prompt_version: PROMPT_VERSION, model: extraction.model, kinds: [...extraction.kinds] };
}

/** The hash new jobs get; null while extraction is off, so no job is created. */
export function currentProfileHash(settings: ExtractionSettings): string | null {
  const profile = profileOf(settings);
  return profile === null ? null : profileHash(profile);
}

/** The provider must be in the scope's `providers_allowed` (docs/memory.md §2, §11). */
export function providerAllowed(settings: ExtractionSettings, scope: string): boolean {
  const entry = settings.scopes.find((s) => s.name === scope);
  return entry?.providers_allowed.includes(settings.memory.extraction.provider) ?? false;
}
