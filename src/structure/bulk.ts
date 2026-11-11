import { levelOf } from "../graph/read.js";
import type { Db } from "../db/connection.js";
import { structureError, targetOf, type StructureError, type Target } from "./request.js";
import { reviewStructure, type StructureContext, type StructureResult } from "./review.js";

/** At most this many targets per form (docs/structure-adoption.md §9). */
export const MAX_BULK_TARGETS = 500;

export interface BulkRequest {
  targets: readonly string[];
}

export interface BulkConfirmed {
  confirmed: number;
  refs: string[];
}

class Refused extends Error {
  constructor(readonly refusal: StructureError) {
    super(refusal.code);
  }
}

/** The one scope all targets name, or the refusal. */
export function parseBulk(request: BulkRequest): { ok: true; scope: string; targets: Target[] } | { ok: false; error: StructureError } {
  const unique = [...new Set(request.targets)];
  if (unique.length === 0 || unique.length > MAX_BULK_TARGETS) {
    return { ok: false, error: structureError("validation-failed", { message: `between 1 and ${String(MAX_BULK_TARGETS)} targets` }) };
  }
  const targets: Target[] = [];
  for (const raw of unique) {
    const target = targetOf(raw);
    if (target === null) return { ok: false, error: structureError("validation-failed", { message: "invalid target" }) };
    targets.push(target);
  }
  const scope = targets[0]?.scope;
  if (scope === undefined || targets.some((t) => t.scope !== scope)) {
    return { ok: false, error: structureError("validation-failed", { message: "all targets must belong to one scope" }) };
  }
  return { ok: true, scope, targets };
}

function refOf(target: Target): string {
  return target.kind === "link" ? `link/${target.id}` : `entity/${target.id}@${String(target.version)}`;
}

/** §9: `confirm` on every target, parents first, all or nothing. */
export function bulkConfirm(db: Db, targets: readonly Target[], context: StructureContext): StructureResult<BulkConfirmed> {
  const levelOfTarget = (t: Target): number => (t.kind === "entity" ? levelOf(db, t.id) : Number.MAX_SAFE_INTEGER);
  const ordered = [...targets].sort((a, b) => levelOfTarget(a) - levelOfTarget(b));
  try {
    return db.transaction((): StructureResult<BulkConfirmed> => {
      const refs: string[] = [];
      for (const target of ordered) {
        const reviewed = reviewStructure(db, target, { target: refOf(target), verdict: "confirm" }, context, "bulk");
        if (!reviewed.ok) throw new Refused(reviewed.error);
        refs.push(...reviewed.value.refs);
      }
      return { ok: true, value: { confirmed: ordered.length, refs } };
    })();
  } catch (error) {
    if (error instanceof Refused) return { ok: false, error: error.refusal };
    throw error;
  }
}
