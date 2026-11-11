import type { ApprovalConfig } from "../config/approval.js";
import type { Db } from "../db/connection.js";
import { tombstoneOf } from "../domain/redacted.js";
import { dayInZone } from "../domain/time.js";
import { moveInClosure } from "../graph/closure.js";
import { writeEntityFts } from "../graph/fts.js";
import { entityRef, linkRef, reviewId } from "../graph/ids.js";
import { uniqueKey } from "../graph/normalize.js";
import { rejectedEnds, unsettledEnds } from "./policy/classify.js";
import { adoptedVersions, aliasesOf, blockingDescendantCount, isSettled, levelOf, loadEntity, pendingVersions, type EntityRow, type EntityStatus } from "../graph/read.js";
import type { Logger } from "../log.js";
import { appendConfirmedLabel } from "../sealed/store.js";
import { nameUnconfirmed } from "../sealed/subjects.js";
import { releaseChildren, type PolicyContext } from "./policy/adopt.js";
import { structureError, type ArchiveRequest, type ReviewRequest, type StructureError, type Target } from "./request.js";

/*
 * The only writer of `review` rows and of `entity_version` rows with `channel = 'approval'`
 * (docs/graph.md K4, §4, §12). Reached only from the approval channel: the review and archive
 * routes and the approval pages (AT1, AT2b). Every function runs in one transaction; the caller
 * logs the access inside an enclosing one.
 */

export interface StructureContext {
  scope: string;
  /** Grant id of the person (`person:<n>`). */
  grantId: string;
  /** Email from the verified credential, stored as `decided_by_identity`. */
  identity: string;
  now: Date;
  zone: string;
  /** `graph.max_depth`: a revert may not restore a place deeper than this. */
  maxDepth: number;
  /** What a person's confirm unblocks for the policy (docs/structure-adoption.md §6). */
  approval: ApprovalConfig | undefined;
  /** The scope is under `sealed.scopes`: only here do the name rules of architecture.md §16.4 bind (C1). */
  sealedScope: boolean;
  log: Logger;
}

/** The path that writes a `review` row (architecture.md §16.4); set by the caller, never taken from a request. */
export type ReviewVia = "single" | "bulk" | "move" | "copy";

export function policyContext(context: StructureContext): PolicyContext {
  return { approval: context.approval, scope: context.scope, now: context.now, zone: context.zone, log: context.log };
}

export interface Reviewed {
  /** The review row on the requested target. */
  review: string;
  target: string;
  status: EntityStatus | "confirmed" | "rejected";
  /** Every reviewed or written ref, for the access log. */
  refs: string[];
}

export interface Archived {
  entity: string;
  status: "archived";
  /** Every archived entity as `entity/<id>@<n>`, deepest first. */
  archived: string[];
}

export type StructureResult<T> = { ok: true; value: T } | { ok: false; error: StructureError };

const fail = <T>(error: StructureError): StructureResult<T> => ({ ok: false, error });

interface VersionRow {
  version: number;
  type: string;
  name: string;
  aliases: string;
  parent_id: string | null;
  status: EntityStatus;
  valid_from: string;
  valid_to: string | null;
  evidence: string | null;
}

type State = Omit<VersionRow, "version">;

function versionOf(db: Db, id: string, version: number): VersionRow | undefined {
  return db
    .prepare(
      "SELECT version, type, name, aliases, parent_id, status, valid_from, valid_to, evidence FROM entity_version WHERE id = ? AND version = ?",
    )
    .get(id, version) as VersionRow | undefined;
}

function reviewOn(db: Db, target: string): string | undefined {
  const row = db.prepare("SELECT id FROM review WHERE target = ?").get(target) as { id: string } | undefined;
  return row?.id;
}

/**
 * A `single` `confirm` the target still admits (architecture.md §16.4): its reviews are only `confirm`s with `via`
 * `bulk`, `move` or null, none of them `single`. With no review at all it is admitted too.
 */
function admitsSingleConfirm(db: Db, target: string): boolean {
  const refused = db
    .prepare("SELECT 1 AS hit FROM review WHERE target = ? AND NOT (verdict = 'confirm' AND (via IS NULL OR via IN ('bulk','move')))")
    .get(target);
  return refused === undefined;
}

export function insertReview(
  db: Db,
  context: StructureContext,
  row: { target: string; verdict: ReviewRequest["verdict"]; reason: string | null; newVersion: number | null; via: ReviewVia },
): string {
  const { seq } = db.prepare("SELECT coalesce(max(seq), 0) + 1 AS seq FROM review").get() as { seq: number };
  const id = reviewId(context.scope, seq);
  db.prepare(
    `INSERT INTO review (seq, id, target, verdict, decided_by, decided_by_identity, decided_at, reason, new_version, via)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(seq, id, row.target, row.verdict, context.grantId, context.identity, context.now.toISOString(), row.reason, row.newVersion, row.via);
  return id;
}

export function insertApprovalVersion(
  db: Db,
  context: StructureContext,
  entity: EntityRow,
  state: State,
  change: "confirm" | "revert" | "archive",
  reason: string,
): number {
  const version = entity.version + 1;
  db.prepare(
    `INSERT INTO entity_version (id, version, type, name, aliases, parent_id, status, valid_from, valid_to,
       evidence, change, channel, changed_by, changed_at, reason)
     VALUES (@id, @version, @type, @name, @aliases, @parent_id, @status, @valid_from, @valid_to, @evidence,
       @change, 'approval', @by, @at, @reason)`,
  ).run({ ...state, id: entity.id, version, change, by: context.grantId, at: context.now.toISOString(), reason });
  return version;
}

export function stateOf(row: VersionRow | EntityRow): State {
  return {
    type: row.type,
    name: row.name,
    aliases: row.aliases,
    parent_id: row.parent_id,
    status: row.status,
    valid_from: row.valid_from,
    valid_to: row.valid_to,
    evidence: row.evidence,
  };
}

function today(context: StructureContext): string {
  return dayInZone(context.now, context.zone);
}

/** One review row per pending version; the requested target's review id is returned. */
function reviewAll(
  db: Db,
  context: StructureContext,
  entity: EntityRow,
  pending: readonly number[],
  verdict: "confirm" | "revert",
  reason: string | null,
  newVersion: number | null,
  via: "single" | "bulk",
): string {
  let last = "";
  for (const version of pending) {
    last = insertReview(db, context, { target: entityRef(entity.id, version), verdict, reason, newVersion, via });
  }
  return last;
}

function confirmEntity(db: Db, context: StructureContext, entity: EntityRow, pending: readonly number[], reason: string | null, via: "single" | "bulk"): StructureResult<Reviewed> {
  if (entity.parent_id !== null) {
    const parent = loadEntity(db, entity.parent_id);
    if (parent === undefined || !isSettled(db, parent)) return fail(structureError("parent-unconfirmed", { current: entityRef(entity.parent_id) }));
  }
  const newVersion = entity.status === "unconfirmed" ? insertApprovalVersion(db, context, entity, { ...stateOf(entity), status: "active" }, "confirm", reason ?? "confirmed") : null;
  const review = reviewAll(db, context, entity, pending, "confirm", reason, newVersion, via);
  // A person's single confirm sets the confirmed name, and the subject rows of sealed versions follow it (16.4, R3).
  if (via === "single" && context.sealedScope) appendConfirmedLabel(db, entity.id, context.grantId, context.now);
  releaseChildren(db, policyContext(context), entity.id);
  const refs = pending.map((v) => entityRef(entity.id, v));
  if (newVersion !== null) refs.push(entityRef(entity.id, newVersion));
  return {
    ok: true,
    value: { review, target: entityRef(entity.id, entity.version), status: "active", refs },
  };
}

/** The checks a move would make, for the place a revert restores. */
function placeError(db: Db, context: StructureContext, entity: EntityRow, parentId: string | null): StructureError | null {
  if (parentId === null) return null;
  const parent = loadEntity(db, parentId);
  if (parent === undefined || parent.status === "archived") return structureError("parent-archived", { current: entityRef(parentId) });
  const inside = db.prepare("SELECT 1 AS hit FROM entity_closure WHERE ancestor_id = ? AND descendant_id = ?").get(entity.id, parentId);
  if (inside !== undefined) return structureError("cycle", { current: entityRef(parentId) });
  const { height } = db.prepare("SELECT max(depth) AS height FROM entity_closure WHERE ancestor_id = ?").get(entity.id) as { height: number };
  if (levelOf(db, parentId) + 1 + height > context.maxDepth) return structureError("depth-limit");
  return null;
}

/**
 * The checks for a new place, literal duplicate included: a reverted or requested move (docs/structure-adoption.md §5).
 * An entity `alongside` accepts may keep the same name there, because it stood beside this one before.
 */
export function checkNewPlace(db: Db, context: StructureContext, entity: EntityRow, parentId: string | null, alongside: (id: string) => boolean = () => false): StructureError | null {
  const place = placeError(db, context, entity, parentId);
  if (place !== null) return place;
  const twin = literalDuplicate(db, entity, { ...stateOf(entity), parent_id: parentId }, alongside);
  return twin === null ? null : structureError("duplicate-candidate", { current: entityRef(twin) });
}

/** Same parent, type and `uniqueKey` among live current versions, the entity itself and those `alongside` accepts excluded. */
function literalDuplicate(db: Db, entity: EntityRow, state: State, alongside: (id: string) => boolean = () => false): string | null {
  const rows = db
    .prepare("SELECT id, name FROM entity_current WHERE parent_id IS ? AND type = ? AND status <> 'archived' AND id <> ?")
    .all(state.parent_id, state.type, entity.id) as { id: string; name: string }[];
  const wanted = uniqueKey(state.name);
  return rows.find((row) => uniqueKey(row.name) === wanted && !alongside(row.id))?.id ?? null;
}

/** D65: back to the state before the first pending version; a pending create is archived. */
function revertEntity(db: Db, context: StructureContext, entity: EntityRow, pending: readonly number[], reason: string, via: "single" | "bulk"): StructureResult<Reviewed> {
  const first = pending[0];
  if (first === undefined) throw new Error("revert without pending versions");
  let state: State;
  if (first === 1) {
    if (blockingDescendantCount(db, entity.id) > 0) return fail(structureError("has-children", { current: entityRef(entity.id, entity.version) }));
    state = { ...stateOf(entity), status: "archived", valid_to: today(context) };
  } else {
    const before = versionOf(db, entity.id, first - 1);
    if (before === undefined) throw new Error(`version ${String(first - 1)} of ${entity.id} is missing`);
    if (before.parent_id !== entity.parent_id) {
      const error = placeError(db, context, entity, before.parent_id);
      if (error !== null) return fail(error);
    }
    state = stateOf(before);
    if (state.parent_id !== entity.parent_id || state.name !== entity.name) {
      const twin = literalDuplicate(db, entity, state);
      if (twin !== null) return fail(structureError("duplicate-candidate", { current: entityRef(twin) }));
    }
  }
  const newVersion = insertApprovalVersion(db, context, entity, state, "revert", reason);
  if (state.parent_id !== entity.parent_id) moveInClosure(db, entity.id, state.parent_id);
  if (state.name !== entity.name || state.aliases !== entity.aliases) writeEntityFts(db, entity.seq, state.name, aliasesOf(state));
  const review = reviewAll(db, context, entity, pending, "revert", reason, newVersion, via);
  releaseChildren(db, policyContext(context), entity.id);
  return {
    ok: true,
    value: {
      review,
      target: entityRef(entity.id, entity.version),
      status: state.status,
      refs: [...pending.map((v) => entityRef(entity.id, v)), entityRef(entity.id, newVersion)],
    },
  };
}

/**
 * A person confirms the current name on its own (architecture.md §16.4): one `single` `confirm` on the current
 * version, which changes no status, writes no version and adopts nothing.
 */
function confirmName(db: Db, context: StructureContext, entity: EntityRow, reason: string | null): StructureResult<Reviewed> {
  const target = entityRef(entity.id, entity.version);
  const review = insertReview(db, context, { target, verdict: "confirm", reason, newVersion: null, via: "single" });
  appendConfirmedLabel(db, entity.id, context.grantId, context.now);
  return { ok: true, value: { review, target, status: entity.status, refs: [target] } };
}

function reviewEntity(
  db: Db,
  context: StructureContext,
  target: Extract<Target, { kind: "entity" }>,
  request: ReviewRequest,
  via: "single" | "bulk",
): StructureResult<Reviewed> {
  const entity = loadEntity(db, target.id);
  if (entity === undefined || target.version > entity.version) return fail(structureError("not-found"));
  if (tombstoneOf(db, entityRef(entity.id)) !== undefined) return fail(structureError("redacted"));
  const current = entityRef(entity.id, entity.version);
  const reviewed = reviewOn(db, request.target) !== undefined;
  const pending = pendingVersions(db, entity.id);
  const adopted = adoptedVersions(db, entity.id);
  const reason = request.reason?.trim() ?? null;
  // Only in a sealed scope (C1): with nothing pending, or after a `bulk`, `move` or old `confirm`, a single confirm names it.
  const nameOnly =
    context.sealedScope && via === "single" && request.verdict === "confirm" && target.version === entity.version && entity.status !== "archived" &&
    pending.length === 0 && (reviewed || adopted.length === 0) && admitsSingleConfirm(db, request.target);
  if (nameOnly) return confirmName(db, context, entity, reason);
  if (reviewed) return fail(structureError("already-decided", { current }));
  // An older adopted version can still be taken back, with what was adopted after it (§8).
  const olderAdopted = request.verdict === "revert" && pending.length === 0 && adopted.includes(target.version);
  if (target.version !== entity.version && !olderAdopted) return fail(structureError("version-outdated", { current }));
  if (pending.length === 0 && adopted.length === 0) return fail(structureError("already-decided", { current }));
  if (request.verdict === "revert") {
    // What waits comes first; without it, a person takes back the newest adoption as a new version (§8).
    const adoption = olderAdopted ? adopted.filter((v) => v >= target.version) : adopted.slice(-1);
    return revertEntity(db, context, entity, pending.length > 0 ? pending : adoption, reason ?? "", via);
  }
  // A bulk confirm never sets a confirmed name, so it may not pass over one that differs, nor over a name listed under `sealed-subject` (§16.4).
  if (via === "bulk" && context.sealedScope && nameUnconfirmed(db, entity)) return fail(structureError("name-unconfirmed", { current }));
  return confirmEntity(db, context, entity, pending.length > 0 ? pending : adopted, reason, via);
}

function reviewLink(db: Db, context: StructureContext, target: Extract<Target, { kind: "link" }>, request: ReviewRequest, via: "single" | "bulk"): StructureResult<Reviewed> {
  const link = db.prepare("SELECT id, origin FROM link WHERE id = ?").get(target.id) as { id: string; origin: string } | undefined;
  if (link === undefined) return fail(structureError("not-found"));
  const ref = linkRef(link.id);
  if (link.origin !== "proposed" || reviewOn(db, ref) !== undefined) return fail(structureError("already-decided", { current: ref }));
  const verdict = request.verdict === "reject" ? "reject" : "confirm";
  // A redacted link is refused as redacted by the guard of insertReview, before any question of its ends.
  if (verdict === "confirm" && tombstoneOf(db, ref) === undefined) {
    // A confirmed link to a rule or entity rejected later would contradict the graph: the end is decided
    // first, and releaseLinksAt adopts the link with it (D309). Rejecting the link needs no end.
    const ends = db.prepare("SELECT from_ref, to_ref FROM link WHERE id = ?").get(link.id) as { from_ref: string; to_ref: string };
    const [waiting] = [...rejectedEnds(db, ends.from_ref, ends.to_ref), ...unsettledEnds(db, ends.from_ref, ends.to_ref)];
    if (waiting !== undefined) return fail(structureError("end-unconfirmed", { current: waiting }));
  }
  const review = insertReview(db, context, { target: ref, verdict, reason: request.reason?.trim() ?? null, newVersion: null, via });
  return {
    ok: true,
    value: { review, target: ref, status: verdict === "confirm" ? "confirmed" : "rejected", refs: [ref] },
  };
}

/** `POST /v1/reviews` (§12) on an entity version or a proposed link of `context.scope`; `via` names the calling path, never a request field. */
export function reviewStructure(db: Db, target: Target, request: ReviewRequest, context: StructureContext, via: "single" | "bulk"): StructureResult<Reviewed> {
  return db.transaction((): StructureResult<Reviewed> =>
    target.kind === "entity" ? reviewEntity(db, context, target, request, via) : reviewLink(db, context, target, request, via),
  )();
}

/** Live descendants of `id` (and `id`) without the redacted, which can never be archived, deepest first, so the has-children trigger never fires. */
function subtreeBottomUp(db: Db, id: string): EntityRow[] {
  const ids = db
    .prepare(
      `SELECT c.descendant_id AS id FROM entity_closure c JOIN entity_current k ON k.id = c.descendant_id
        WHERE c.ancestor_id = ? AND k.status <> 'archived'
          AND NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'entity/' || k.id)
        ORDER BY c.depth DESC, c.descendant_id`,
    )
    .all(id) as { id: string }[];
  return ids.map(({ id: one }) => {
    const row = loadEntity(db, one);
    if (row === undefined) throw new Error(`entity ${one} vanished`);
    return row;
  });
}

/** `POST /v1/entities/:id/archive` (§12): final; `cascade` archives the subtree deepest first. */
export function archiveEntity(db: Db, id: string, request: ArchiveRequest, context: StructureContext): StructureResult<Archived> {
  return db.transaction((): StructureResult<Archived> => {
    const entity = loadEntity(db, id);
    if (entity === undefined) return fail(structureError("not-found"));
    if (tombstoneOf(db, entityRef(entity.id)) !== undefined) return fail(structureError("redacted"));
    const current = entityRef(entity.id, entity.version);
    if (entity.status === "archived") return fail(structureError("already-decided", { current }));
    if (request.version !== entity.version) return fail(structureError("version-outdated", { current }));
    if (!request.cascade && blockingDescendantCount(db, entity.id) > 0) return fail(structureError("has-children", { current }));
    const reason = request.reason.trim();
    const day = today(context);
    const archived = subtreeBottomUp(db, entity.id).map((row) => {
      const version = insertApprovalVersion(db, context, row, { ...stateOf(row), status: "archived", valid_to: day }, "archive", reason);
      return entityRef(row.id, version);
    });
    return { ok: true, value: { entity: entityRef(entity.id, entity.version + 1), status: "archived", archived } };
  })();
}
