import type { GraphWriteDeps } from "../../graph/deps.js";
import { pathOf, structureUrl } from "../../graph/read.js";
import type { MovePlan } from "../../graph/entities.js";
import type { PathStep } from "../../graph/errors.js";

/** The only inserter of `move_request` (docs/structure-adoption.md §5); a person decides it. */

export interface MoveRequestOut {
  id: string;
  status: "open" | "applied" | "declined";
  subtree_size: number;
  to_path: PathStep[];
  approval_url: string;
}

export function requestUrl(publicUrl: string, scope: string, id: string): string {
  return structureUrl(publicUrl, scope, id);
}

function out(deps: GraphWriteDeps, row: { id: string; status: MoveRequestOut["status"]; subtree_size: number; to_parent: string | null }): MoveRequestOut {
  return {
    id: row.id,
    status: row.status,
    subtree_size: row.subtree_size,
    to_path: row.to_parent === null ? [] : pathOf(deps.db, row.to_parent),
    approval_url: requestUrl(deps.publicUrl, deps.scope, row.id),
  };
}

/**
 * One open request per entity, whatever it asks for: a machine cannot pile up what a person must work through.
 * A decided one only answers the same move on its version.
 */
export function holdMove(deps: GraphWriteDeps, plan: MovePlan, input: { parent_id: string | null; reason: string }): MoveRequestOut {
  const db = deps.db;
  const { row } = plan;
  const known = db
    .prepare(
      `SELECT id, status, subtree_size, to_parent FROM move_request
        WHERE entity_id = @id AND (status = 'open' OR (to_parent IS @to AND base_version = @version)) ORDER BY status = 'open' DESC, seq DESC LIMIT 1`,
    )
    .get({ id: row.id, to: input.parent_id, version: row.version }) as { id: string; status: MoveRequestOut["status"]; subtree_size: number; to_parent: string | null } | undefined;
  if (known !== undefined) return out(deps, known);
  const { seq } = db.prepare("SELECT coalesce(max(seq), 0) + 1 AS seq FROM move_request").get() as { seq: number };
  const id = `${deps.scope}-q${String(seq).padStart(4, "0")}`;
  // A no to a place the entity is already below says nothing about the tree under that place (§5).
  const above = input.parent_id !== null && db.prepare("SELECT 1 AS hit FROM entity_closure WHERE ancestor_id = ? AND descendant_id = ?").get(input.parent_id, row.id) !== undefined;
  db.prepare(
    `INSERT INTO move_request (seq, id, entity_id, base_version, from_parent, to_parent, subtree_size, holds_below, reason, channel,
       requested_by, requested_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
  ).run(seq, id, row.id, row.version, row.parent_id, input.parent_id, plan.subtreeSize, above || input.parent_id === null ? 0 : 1, input.reason.trim(), deps.actor.channel, deps.actor.grantId, deps.now.toISOString());
  // What the person is asked about, fixed: parts moved away later still belong to this answer (§5).
  db.prepare("INSERT INTO move_request_member (request_id, entity_id) SELECT ?, descendant_id FROM entity_closure WHERE ancestor_id = ?").run(id, row.id);
  return out(deps, { id, status: "open", subtree_size: plan.subtreeSize, to_parent: input.parent_id });
}
