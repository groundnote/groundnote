import { MANDATORY_EXCEPTIONS } from "../config/approval.js";
import type { Db } from "../db/connection.js";
import type { Adoption } from "../domain/adoption.js";
import type { Trust, TrustLevel } from "./schemas.js";

/**
 * Every mandatory exception (docs/approval-modes.md §5.4) blocks adoption, so each keeps its proposal out of the default
 * view (§17.2, D444); derived, so a new one is held without a change here. `contradiction` reads as `conflict` from V2.
 */
export const HELD_EXCEPTIONS: readonly string[] = MANDATORY_EXCEPTIONS;
const HELD_JSON = JSON.stringify(HELD_EXCEPTIONS);

/**
 * Whether the default view (no `include_proposals` given) keeps a proposal out (§17.2 "Default view"): no classification
 * up to this version (it waits for the quote check, or was replaced while waiting), the newest one raised one of
 * {@link HELD_EXCEPTIONS}, the proposal was replaced (`proposal_replaced`, it left the queues for its successor), or the
 * newest source check up to it lost the quote or held a suspect speaker label back. Both checks are read, not a
 * classification: on a proposal never confirmed the source refresh writes no version, and `classification` is unique per
 * version (D126). Fail closed: what was never classified cannot have shown that it needs no person. Read like `trust`,
 * never stored; an explicit `include_proposals: true` shows it, marked unconfirmed.
 */
export function heldFromDefaultView(db: Db, ruleId: string, version: number): boolean {
  const row = db
    .prepare(
      `WITH newest AS (SELECT exceptions FROM classification WHERE rule_id = @id AND version <= @version ORDER BY id DESC LIMIT 1)
       SELECT NOT EXISTS (SELECT 1 FROM newest) AS unclassified,
              EXISTS (SELECT 1 FROM newest, json_each(newest.exceptions) e
                       WHERE e.value IN (SELECT value FROM json_each(@held))) AS excepted,
              EXISTS (SELECT 1 FROM proposal_replaced WHERE rule_id = @id) AS replaced,
              coalesce((SELECT outcome FROM rule_source_check WHERE rule_id = @id AND rule_version <= @version
                         ORDER BY id DESC LIMIT 1), '') IN ('quote-lost', 'speaker-suspect') AS checked`,
    )
    .get({ id: ruleId, version, held: HELD_JSON }) as { unclassified: number; excepted: number; replaced: number; checked: number };
  return row.unclassified === 1 || row.excepted === 1 || row.replaced === 1 || row.checked === 1;
}

/** The statuses a head can have (rejected never heads a bundle, invariant 8). */
export type HeadStatus = "confirmed" | "proposed" | "superseded";

/**
 * The trust of a head (architecture.md §17.2), from its status and the newest `confirm`/`review` decision
 * (`adoptionOf`). Until V2 no head is in conflict, and until V3/V6 a decision reads only as `person` (origin
 * `grant`) or `policy` (origin `auto`). A superseded head is still confirmed: a search shows it only while it is in
 * force (`isVisible`), and `read_rule` shows its `superseded_by` beside it.
 */
export function trustOf(status: HeadStatus, adoption: Pick<Adoption, "kind"> | null): Trust {
  if (status === "proposed") return { level: "unconfirmed", basis: null, conflicts: [] };
  const basis = adoption === null ? null : adoption.kind === "person" ? "person" : "policy";
  return { level: "confirmed", basis, conflicts: [] };
}

const ORDER: Readonly<Record<TrustLevel, number>> = { confirmed: 0, unconfirmed: 1, conflict: 2 };

/**
 * Stable partition of the bundles the limit kept (§17.2 "Order"): confirmed, unconfirmed, conflict, inside each in the
 * order the stages gave. A bundle without a level (`null`: a Notion passage, D404/D405) keeps its place; the statements
 * are ordered among the other places.
 */
export function orderByTrust<T>(bundles: readonly T[], levelOf: (bundle: T) => TrustLevel | null): T[] {
  const ordered = bundles
    .flatMap((bundle, i) => {
      const level = levelOf(bundle);
      return level === null ? [] : [{ bundle, i, rank: ORDER[level] }];
    })
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .map(({ bundle }) => bundle)
    .values();
  return bundles.map((bundle) => (levelOf(bundle) === null ? bundle : (ordered.next().value ?? bundle)));
}
