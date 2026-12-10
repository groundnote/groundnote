import { answerError, type Db } from "../../db/connection.js";
import type { HeldDuplicates } from "../../trust/rerun-schemas.js";
import type { Classification } from "./classify.js";
import { duplicateOriginal, volumeExclusion, type DuplicatePage, type DuplicateVerdict, type Head } from "./duplicate-original.js";

export { duplicatePage, HEAD_CLASSIFICATIONS, SAME_HEADS, SIMILAR_CANDIDATES, type DuplicatePage } from "./duplicate-original.js";

/*
 * The measurement of held duplicates and `volume` (D481), read only: counts of the approval rerun's page for a decision
 * on a standing discard policy (E-046), by the policy's own predicate (`duplicate-original.ts`). It decides nothing and
 * stores nothing: what its classifications write as a cache (`source_reading`) is rolled back. No text, no quote, no id
 * leaves it.
 */

export const noDuplicates = (): HeldDuplicates => ({
  same: { confirmed: 0, open: 0 },
  similar: { confirmed: 0, open: 0 },
  excluded: {},
  truncated: 0,
  volume: { first: 0, any: 0, excluded: {} },
  union: { same_or_volume_first: 0, same_or_volume_any: 0, duplicate_or_volume_first: 0, duplicate_or_volume_any: 0 },
});

/** Counts one held proposal, each at most once per counter; a read that fails counts as `none|unread` and the page goes on, unless it lost the transaction. */
export function countDuplicates(db: Db, row: Head, classification: Classification, counts: HeldDuplicates, page: DuplicatePage): void {
  const volume = { first: false, any: false };
  if (classification.exceptions.includes("volume")) {
    const kept = volumeExclusion(db, row);
    if (kept === null) {
      volume.any = true;
      volume.first = classification.exceptions[0] === "volume";
    } else counts.volume.excluded[kept] = (counts.volume.excluded[kept] ?? 0) + 1;
  }
  const verdict = classification.patterns.includes("contra-duplicate") ? readVerdict(db, row, classification, page) : null;
  if (verdict?.truncated === true) counts.truncated += 1;
  if (verdict !== null && "excluded" in verdict) counts.excluded[verdict.excluded] = (counts.excluded[verdict.excluded] ?? 0) + 1;
  if (verdict !== null && "likeness" in verdict) counts[verdict.likeness][verdict.original.status === "confirmed" ? "confirmed" : "open"] += 1;
  if (volume.any) counts.volume.any += 1;
  if (volume.first) counts.volume.first += 1;
  const duplicate = verdict !== null && "likeness" in verdict;
  const equal = duplicate && verdict.likeness === "same";
  if (equal || volume.first) counts.union.same_or_volume_first += 1;
  if (equal || volume.any) counts.union.same_or_volume_any += 1;
  if (duplicate || volume.first) counts.union.duplicate_or_volume_first += 1;
  if (duplicate || volume.any) counts.union.duplicate_or_volume_any += 1;
}

/** Carries what was read out of the transaction that is rolled back. */
class Read extends Error {
  constructor(readonly verdict: DuplicateVerdict) {
    super("read only");
  }
}

/** A failed read is counted, except where it cost the caller its transaction: then the run ends with that error (D482). */
function readVerdict(db: Db, row: Head, classification: Classification, page: DuplicatePage): DuplicateVerdict {
  const read = db.transaction((): DuplicateVerdict => {
    throw new Read(duplicateOriginal(db, row, classification, page));
  });
  return answerError<DuplicateVerdict>(db, read, (error) => {
    if (error instanceof Read) return error.verdict;
    page.context.log.error("duplicate-measure-error", { name: error instanceof Error ? error.name : "unknown" });
    return { excluded: "none|unread" };
  });
}
