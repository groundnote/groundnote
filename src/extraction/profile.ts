import type { Config } from "../config/file.js";
import { profileHash, type ExtractionProfile } from "../contracts/extraction.js";

/**
 * Version of the rendered prompt; a change here is a change of `profile_hash` and a new job per version, unless
 * `SUPERSEDED_WITHOUT_REEXTRACTION` names the version before.
 */
export const PROMPT_VERSION = "p4";

/**
 * Prompt versions the current one supersedes without a new job per stored version (D436): their ended jobs stay the
 * result of their version, their open jobs have not run and take the current hash. `p4` reads attachments whole and
 * cuts windows per part; re-extracting every stored version for that would cost the store's price again, so only
 * the mails cut so far are queued again, by their own path. A later version re-extracts unless it names its
 * predecessor here, with the reason in its decision record.
 */
export const SUPERSEDED_WITHOUT_REEXTRACTION: readonly string[] = ["p3"];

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

/** The hashes of `SUPERSEDED_WITHOUT_REEXTRACTION` under the current model and kinds; empty while extraction is off. */
export function supersededHashes(settings: ExtractionSettings): string[] {
  const profile = profileOf(settings);
  if (profile === null) return [];
  return SUPERSEDED_WITHOUT_REEXTRACTION.map((version) => profileHash({ ...profile, prompt_version: version }));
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
