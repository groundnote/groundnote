import type { RecipientSet, SealedDates } from "./statements.js";

/**
 * The pure comparison of a signer's `SealedDates` with a version (architecture.md §16.14 4e-1b): no key, no store, shared
 * by the host at intake and the holder when it is served a version (4e-2). The signature is checked by the caller.
 */

export const DATES_NAMESPACE = "groundnote-sealed-dates";

/** What the statement must name: the version as the host stores or serves it and the hash of its blob. */
export interface DatedVersion {
  instance: string;
  scope: string;
  sid: string;
  n: number;
  blobSha256: string;
  validUntil: string | null;
  documentDate: string | null;
}

/** The strict epoch a blob's set is checked against (S5): its own epoch for `strict`, the set's `strict_epoch` for `standard`. */
export function blobStrictEpoch(set: RecipientSet): number {
  return set.tier === "strict" ? set.epoch : set.strict_epoch;
}

/** Instance, scope, sid, `n`, blob hash and both days equal; a day absent on one side is null on the other. */
export function datesMatch(statement: SealedDates, version: DatedVersion): boolean {
  return (
    statement.instance === version.instance &&
    statement.scope === version.scope &&
    statement.sid === version.sid &&
    statement.n === version.n &&
    statement.blob_sha256 === version.blobSha256 &&
    statement.valid_until === version.validUntil &&
    statement.document_date === version.documentDate
  );
}

/** A statement never names a strict epoch below the blob's (S5): a signer an older epoch dropped binds nothing newer. */
export function datesEpochCovers(statement: SealedDates, blobEpoch: number): boolean {
  return statement.strict_epoch >= blobEpoch;
}
