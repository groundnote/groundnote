import type { RequestPurpose } from "../../src/search/rerank/probe.js";

/**
 * Named requests of stage c for variant 7 (eval/nutzen/SCHNITT.md §7.12): deterministic, model-free, from the search
 * text and its purpose alone. None is released (`RELEASED_REQUESTS` in variants.ts); a release is a PR with Ruben's
 * wording and date.
 */
export const REQUESTS: Readonly<Record<string, (text: string, purpose: RequestPurpose) => string>> = {
  "purpose-stated": (text, purpose) => (purpose === "message" ? `An incoming message. What on record bears on it: ${text}` : `A question. What on record answers it: ${text}`),
};
