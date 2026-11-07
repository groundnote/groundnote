import type { DerivedTarget, RedactionTargets } from "../contracts/ports.js";
import type { RedactionTable } from "../db/redaction-columns.js";

/**
 * The extraction tables hold ids, enums, counts and texts written by code (D312): no column carries
 * source text or a model's words, so nothing is redacted in them. A context pack is never stored; a
 * claim keeps refs only, and a result for a source with a tombstone ends as `skipped(source-redacted)`.
 * The integration lists the four tables among the classified ones of the redaction schema test.
 */
export const extractionRedaction: RedactionTargets = {
  tables(): readonly RedactionTable[] {
    return [];
  },
  derived(): readonly DerivedTarget[] {
    return [];
  },
};
