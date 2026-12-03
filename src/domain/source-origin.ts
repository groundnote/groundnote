/**
 * Owners whose text Groundnote fetched itself, or a service grant of the operator's own infrastructure: a feeder
 * (`feeder:*`), an ingest connector (`connector:*`) and a `service:*` grant (docs/approval-modes.md §4 condition 2).
 */
const FETCHING_OWNERS = ["feeder:", "connector:", "service:"] as const;

/**
 * Whether a stored source is mediated (threat model FE22, D494): a caller sent its text, Groundnote fetched none of it,
 * as `source_store` and a person's `POST /v1/sources` do. Read from `source.feeder`, the owner version 1 fixed and no
 * later version can change, so the mark lasts as long as the source. Fail closed: an owner of no known kind counts as
 * mediated. A `manual` source is the caller's own words by its kind and is never marked.
 */
export function isMediated(source: { kind: string; feeder: string }): boolean {
  return source.kind !== "manual" && !FETCHING_OWNERS.some((prefix) => source.feeder.startsWith(prefix));
}
