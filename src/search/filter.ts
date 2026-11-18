import { z } from "zod";
import type { Db } from "../db/connection.js";
import { Relation } from "../domain/schemas.js";
import { currentVersion, type VersionRow } from "./rows.js";

export const MAX_SUCCESSOR_HOPS = 20;
const OPEN_END = "9999-12-31";

/** Which versions a search may show (section 7.5). */
export interface Visibility {
  today: string;
  asOf: string | null;
  includeProposals: boolean;
  /** The default view (no `include_proposals` given): proposals it keeps out (architecture.md §17.2); absent: none. */
  held?: (row: VersionRow) => boolean;
}

function validOn(row: VersionRow, day: string): boolean {
  return row.valid_from <= day && day < (row.valid_until ?? OPEN_END) && day <= (row.expires_on ?? OPEN_END);
}

/** The day a search looks at: `as_of` if given, else today in the instance zone. */
export function targetDay(visibility: Visibility): string {
  return visibility.asOf ?? visibility.today;
}

/**
 * Rejected never; proposals only with `include_proposals` and not `held`; confirmed and superseded versions when
 * in force on the target day (`valid_from ≤ day < valid_until`) — a superseded rule stays in force
 * until its successor starts.
 */
export function isVisible(row: VersionRow, visibility: Visibility): boolean {
  switch (row.status) {
    case "rejected":
      return false;
    case "proposed":
      return visibility.includeProposals && visibility.held?.(row) !== true;
    case "confirmed":
    case "superseded":
      return validOn(row, targetDay(visibility));
  }
}

/**
 * The head a hit stands for: the hit itself if visible; a superseded hit no longer in force on the
 * target day is replaced by following `superseded_by` (≤ 20 hops) to a rule in force on that day.
 * Null if none.
 */
export function resolveHead(db: Db, hit: VersionRow, visibility: Visibility): VersionRow | null {
  if (isVisible(hit, visibility)) return hit;
  const day = targetDay(visibility);
  if (hit.status !== "superseded" || hit.valid_until === null || hit.valid_until > day) return null;
  let current = hit;
  for (let hop = 0; hop < MAX_SUCCESSOR_HOPS; hop += 1) {
    if (current.superseded_by === null) return null;
    const next = currentVersion(db, current.superseded_by);
    if (next === undefined) throw new Error(`rule ${current.superseded_by} has no version`);
    if (isVisible(next, visibility)) return next;
    if (next.status !== "superseded") return null;
    current = next;
  }
  return null;
}

const Relations = z.array(Relation);

export function relationsOf(row: VersionRow): Relation[] {
  return Relations.parse(JSON.parse(row.relations));
}

export function hasRelation(row: VersionRow, wanted: { kind: string; name: string }): boolean {
  const name = wanted.name.toLowerCase();
  return relationsOf(row).some((r) => r.kind === wanted.kind && r.name.toLowerCase() === name);
}

/** Same kind and name (case-insensitive), or equal non-null `ref` (section 8, `same-relation`). */
export function sharesRelation(a: readonly Relation[], b: readonly Relation[]): boolean {
  return a.some((x) =>
    b.some(
      (y) =>
        (x.kind === y.kind && x.name.toLowerCase() === y.name.toLowerCase()) ||
        (x.ref !== null && x.ref === y.ref),
    ),
  );
}
