import { z } from "zod";
import type { Db } from "../db/connection.js";
import { REDACTED_TEXT } from "../db/redaction-columns.js";
import { tombstoneOf } from "../domain/redacted.js";
import { moveInClosure } from "../graph/closure.js";
import { entityRef } from "../graph/ids.js";
import { isSettled, loadEntity, pendingVersions } from "../graph/read.js";
import { nameUnconfirmed } from "../sealed/subjects.js";
import { releaseChildren } from "./policy/adopt.js";
import { structureError, type Parsed } from "./request.js";
import { checkNewPlace, insertApprovalVersion, stateOf, insertReview, policyContext, type StructureContext, type StructureResult } from "./review.js";

/** A person's decision on a held move (docs/structure-adoption.md §5). */

const Reason = z.string().min(1).max(1000);
/** `subtree_size`: what the person saw; a subtree that changed since is not what they agreed to. */
export const MoveRequestDecision = z
  .object({ verdict: z.enum(["apply", "decline"]), reason: Reason.optional(), subtree_size: z.coerce.number().int().min(1).optional() })
  .strict();
export type MoveRequestDecision = z.infer<typeof MoveRequestDecision>;

export const MOVE_REQUEST_ID = /^([a-z][a-z0-9-]{1,39})-q\d{4,}$/;

export function scopeOfRequest(id: string): string | null {
  return MOVE_REQUEST_ID.exec(id)?.[1] ?? null;
}

export function parseMoveDecision(body: unknown): Parsed<MoveRequestDecision> {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  if (record.verdict === "decline" && (typeof record.reason !== "string" || record.reason.trim() === "")) {
    return { ok: false, error: structureError("reason-missing") };
  }
  const parsed = MoveRequestDecision.safeParse(body);
  if (!parsed.success) return { ok: false, error: structureError("validation-failed", { issues: parsed.error.issues }) };
  return { ok: true, request: parsed.data };
}

export interface MoveDecided {
  request: string;
  status: "applied" | "declined";
  refs: string[];
}

interface RequestRow {
  id: string;
  entity_id: string;
  base_version: number;
  from_parent: string | null;
  to_parent: string | null;
  reason: string;
  channel: "mcp" | "api";
  requested_by: string;
  status: "open" | "applied" | "declined";
}

/** A person's words on a request one end of which has a tombstone can name that end: the marker, everywhere they would land (docs/redaction.md 3.6). */
function decisionReason(db: Db, row: RequestRow, reason: string | null): string | null {
  if (reason === null) return null;
  const ends = [row.entity_id, row.from_parent, row.to_parent].filter((id) => id !== null);
  return ends.some((id) => tombstoneOf(db, entityRef(id)) !== undefined) ? REDACTED_TEXT : reason;
}

function decide(db: Db, row: Pick<RequestRow, "id">, context: StructureContext, status: "applied" | "declined", reason: string | null, newVersion: number | null): void {
  db.prepare(
    `UPDATE move_request SET status = ?, decided_by = ?, decided_by_identity = ?, decided_at = ?, decision_reason = ?, new_version = ?
      WHERE id = ?`,
  ).run(status, context.grantId, context.identity, context.now.toISOString(), reason, newVersion, row.id);
}

function parentAllowsActive(db: Db, parentId: string | null): boolean {
  if (parentId === null) return true;
  const parent = loadEntity(db, parentId);
  return parent !== undefined && isSettled(db, parent);
}

function apply(db: Db, row: RequestRow, context: StructureContext, reason: string | null, shownSize: number | undefined): StructureResult<MoveDecided> {
  const entity = loadEntity(db, row.entity_id);
  if (entity === undefined) return { ok: false, error: structureError("not-found") };
  const current = entityRef(entity.id, entity.version);
  // A confirm or rename since does not touch the move; another place does (decline it, §5).
  if (entity.status === "archived" || entity.parent_id !== row.from_parent) return { ok: false, error: structureError("version-outdated", { current }) };
  const { size } = db.prepare("SELECT count(*) AS size FROM entity_closure WHERE ancestor_id = ?").get(entity.id) as { size: number };
  if (shownSize !== undefined && shownSize !== size) return { ok: false, error: structureError("version-outdated", { current, message: `the subtree now has ${String(size)} entities` }) };
  if (pendingVersions(db, entity.id).length > 0) return { ok: false, error: structureError("entity-pending", { current }) };
  // The apply's review never sets a confirmed name, so it may not pass over one that differs, nor over a name listed under `sealed-subject` (architecture.md §16.4, C1).
  if (context.sealedScope && nameUnconfirmed(db, entity)) return { ok: false, error: structureError("name-unconfirmed", { current }) };
  const place = checkNewPlace(db, context, entity, row.to_parent);
  if (place !== null) return { ok: false, error: place };
  const version = entity.version + 1;
  db.prepare(
    `INSERT INTO entity_version (id, version, type, name, aliases, parent_id, status, valid_from, valid_to,
       evidence, change, channel, changed_by, changed_at, reason)
     SELECT id, ?, type, name, aliases, ?, status, valid_from, valid_to, evidence, 'move', ?, ?, ?, ? FROM entity_current WHERE id = ?`,
  ).run(version, row.to_parent, row.channel, row.requested_by, context.now.toISOString(), row.reason, entity.id);
  moveInClosure(db, entity.id, row.to_parent);
  const target = entityRef(entity.id, version);
  insertReview(db, context, { target, verdict: "confirm", reason, newVersion: null, via: "move" });
  decide(db, row, context, "applied", reason, version);
  // A yes owns what it stands on (§8), so the entity is a person's now, as far as an active entity may stand there (graph.md §12).
  const moved = loadEntity(db, entity.id);
  const refs = [target];
  if (moved?.status === "unconfirmed" && parentAllowsActive(db, row.to_parent)) {
    const confirmed = insertApprovalVersion(db, context, moved, { ...stateOf(moved), status: "active" }, "confirm", reason ?? "confirmed");
    refs.push(entityRef(entity.id, confirmed));
  }
  releaseChildren(db, policyContext(context), entity.id);
  return { ok: true, value: { request: row.id, status: "applied", refs } };
}

/** `POST /v1/move-requests/:id/decision`. */
export function decideMoveRequest(db: Db, id: string, request: MoveRequestDecision, context: StructureContext): StructureResult<MoveDecided> {
  return db.transaction((): StructureResult<MoveDecided> => {
    const row = db
      .prepare("SELECT id, entity_id, base_version, from_parent, to_parent, reason, channel, requested_by, status FROM move_request WHERE id = ?")
      .get(id) as RequestRow | undefined;
    if (row === undefined) return { ok: false, error: structureError("not-found") };
    if (row.status !== "open") return { ok: false, error: structureError("already-decided", { current: entityRef(row.entity_id) }) };
    if (tombstoneOf(db, entityRef(row.entity_id)) !== undefined) return { ok: false, error: structureError("redacted") };
    if (request.verdict === "apply" && row.to_parent !== null && tombstoneOf(db, entityRef(row.to_parent)) !== undefined) {
      return { ok: false, error: structureError("redacted") };
    }
    const reason = decisionReason(db, row, request.reason?.trim() ?? null);
    if (request.verdict === "apply") return apply(db, row, context, reason, request.subtree_size);
    decide(db, row, context, "declined", reason, null);
    return { ok: true, value: { request: row.id, status: "declined", refs: [entityRef(row.entity_id)] } };
  })();
}
