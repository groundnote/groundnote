import type { Identifier } from "../contracts/identity.js";
import type { Db } from "../db/connection.js";
import { currentEntity } from "../identity/current.js";
import { activeOf, hasValue, toIdentifier } from "../identity/store.js";
import { assertInScope, type GraphDeps } from "./deps.js";
import { redactedRead, tombstoneOf } from "../domain/redacted.js";
import type { Redacted, RedactedMark } from "../domain/schemas.js";
import { GraphError, REMEDY, type Next, type PathStep } from "./errors.js";
import { entityRef, scopeOfEntityId } from "./ids.js";

export type EntityStatus = "active" | "unconfirmed" | "archived";

export interface EntityRow {
  seq: number;
  id: string;
  scope: string;
  created_by: string;
  version: number;
  type: string;
  name: string;
  aliases: string;
  parent_id: string | null;
  status: EntityStatus;
  valid_from: string;
  valid_to: string | null;
  evidence: string | null;
  change: string;
  channel: string;
  changed_by: string;
  changed_at: string;
  reason: string;
}

export interface EntityOut {
  ref: string;
  id: string;
  scope: string;
  type: string;
  name: string;
  aliases: string[];
  status: EntityStatus;
  parent_id: string | null;
  valid_from: string;
  valid_to: string | null;
  children: number;
  pending: boolean;
  approval_url: string | null;
  /** The policy adopted the newest version and no person reviewed it (docs/structure-adoption.md §7). */
  auto_adopted_at: string | null;
}

/** Every graph answer carries the full path of the entity it is about and up to three next steps. */
export interface Guidance {
  path: PathStep[];
  next: Next[];
}

export function aliasesOf(row: Pick<EntityRow, "aliases">): string[] {
  return JSON.parse(row.aliases) as string[];
}

export function loadEntity(db: Db, id: string): EntityRow | undefined {
  return db
    .prepare(
      `SELECT e.seq, e.scope, e.created_by, k.* FROM entity e JOIN entity_current k ON k.id = e.id WHERE e.id = ?`,
    )
    .get(id) as EntityRow | undefined;
}

/** Root first, the entity itself last. */
export function pathOf(db: Db, id: string): PathStep[] {
  const rows = db
    .prepare(
      `SELECT k.id, k.name, k.type, x.redacted_at, x.category FROM entity_closure c JOIN entity_current k ON k.id = c.ancestor_id
         LEFT JOIN redaction x ON x.target = 'entity/' || k.id
        WHERE c.descendant_id = ? ORDER BY c.depth DESC`,
    )
    .all(id) as { id: string; name: string; type: string; redacted_at: string | null; category: RedactedMark["category"] | null }[];
  return rows.map((row) =>
    row.redacted_at === null || row.category === null
      ? { id: row.id, name: row.name, type: row.type }
      : { ref: entityRef(row.id), redacted: { at: row.redacted_at, category: row.category } },
  );
}

/** The path as names, root first, for places that show one line of text; a redacted entity is its marker there. */
export function pathNames(db: Db, id: string): string[] {
  return db
    .prepare(
      `SELECT k.name FROM entity_closure c JOIN entity_current k ON k.id = c.ancestor_id
        WHERE c.descendant_id = ? ORDER BY c.depth DESC`,
    )
    .pluck()
    .all(id) as string[];
}

/** The entity and its ancestors, root first. */
export function ancestorIds(db: Db, id: string): string[] {
  return db.prepare("SELECT ancestor_id FROM entity_closure WHERE descendant_id = ? ORDER BY depth DESC").pluck().all(id) as string[];
}

/** Level of an entity: 1 for the top level. */
export function levelOf(db: Db, id: string): number {
  const row = db.prepare("SELECT count(*) AS n FROM entity_closure WHERE descendant_id = ?").get(id) as { n: number };
  return row.n;
}

export function childCount(db: Db, id: string): number {
  const row = db
    .prepare(
      `SELECT count(*) AS n FROM entity_closure c JOIN entity_current k ON k.id = c.descendant_id
        WHERE c.ancestor_id = ? AND c.depth = 1 AND k.status <> 'archived'`,
    )
    .get(id) as { n: number };
  return row.n;
}

/**
 * What stops an archive without cascade: live descendants at any depth, without the redacted, which can never be
 * archived and which `has-children` in `entity_version_rules` ignores for that reason (docs/redaction.md 3.4). Any
 * depth, because a live entity below a redacted child has no live parent left to hold it back.
 */
export function blockingDescendantCount(db: Db, id: string): number {
  const row = db
    .prepare(
      `SELECT count(*) AS n FROM entity_closure c JOIN entity_current k ON k.id = c.descendant_id
        WHERE c.ancestor_id = ? AND c.depth >= 1 AND k.status <> 'archived'
          AND NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'entity/' || k.id)`,
    )
    .get(id) as { n: number };
  return row.n;
}

/**
 * Agent versions without a review after the latest approval version or a person's confirm: a person's yes owns
 * what it stands on. A revert ends nothing, what it left stays open (§12, structure-adoption.md §8).
 */
function unreviewedVersions(db: Db, id: string): { version: number; adopted: number }[] {
  return db
    .prepare(
      `SELECT v.version, EXISTS (SELECT 1 FROM structure_adoption s WHERE s.target = 'entity/' || v.id || '@' || v.version) AS adopted
         FROM entity_version v
        WHERE v.id = @id AND v.channel <> 'approval'
          AND v.version > coalesce((SELECT max(a.version) FROM entity_version a
                                     WHERE a.id = @id AND a.channel = 'approval' AND a.change <> 'revert'), 0)
          AND v.version > coalesce((SELECT max(y.version) FROM entity_version y JOIN review c ON c.target = 'entity/' || y.id || '@' || y.version
                                     WHERE y.id = @id AND c.verdict = 'confirm'), 0)
          AND NOT EXISTS (SELECT 1 FROM review r WHERE r.target = 'entity/' || v.id || '@' || v.version)
        ORDER BY v.version`,
    )
    .all({ id }) as { version: number; adopted: number }[];
}

/** What waits for a person: unreviewed versions the policy did not adopt. */
export function pendingVersions(db: Db, id: string): number[] {
  return unreviewedVersions(db, id).filter((r) => r.adopted === 0).map((r) => r.version);
}

/** Versions the policy adopted and no person reviewed: what a person can still take back. */
export function adoptedVersions(db: Db, id: string): number[] {
  return unreviewedVersions(db, id).filter((r) => r.adopted === 1).map((r) => r.version);
}

/** A parent a child may be adopted under or confirmed under: a person confirmed it, or the policy adopted its create. */
export function isSettled(db: Db, row: Pick<EntityRow, "id" | "status">): boolean {
  if (row.status === "active") return true;
  if (row.status !== "unconfirmed") return false;
  return db.prepare("SELECT 1 AS hit FROM structure_adoption WHERE target = ?").get(entityRef(row.id, 1)) !== undefined;
}

/** What the policy needs of a parent: settled, and nothing of it waits (a pending move or rename may be undone). */
export function isClear(db: Db, row: Pick<EntityRow, "id" | "status">): boolean {
  return isSettled(db, row) && pendingVersions(db, row.id).length === 0;
}

/** The newest adoption no person looked at: what the entity's current state still stands on. */
function autoAdoptedAt(db: Db, row: Pick<EntityRow, "id">): string | null {
  const newest = adoptedVersions(db, row.id).at(-1);
  if (newest === undefined) return null;
  const adopted = db.prepare("SELECT decided_at FROM structure_adoption WHERE target = ?").get(entityRef(row.id, newest)) as { decided_at: string };
  return adopted.decided_at;
}

export function structureUrl(publicUrl: string, scope: string, id: string): string {
  return `${publicUrl}/approval/structure?scope=${encodeURIComponent(scope)}#${id}`;
}

export function toEntityOut(deps: Pick<GraphDeps, "db" | "publicUrl">, row: EntityRow): EntityOut {
  const pending = pendingVersions(deps.db, row.id).length > 0;
  return {
    ref: entityRef(row.id, row.version),
    id: row.id,
    scope: row.scope,
    type: row.type,
    name: row.name,
    aliases: aliasesOf(row),
    status: row.status,
    parent_id: row.parent_id,
    valid_from: row.valid_from,
    valid_to: row.valid_to,
    children: childCount(deps.db, row.id),
    pending,
    approval_url: pending ? structureUrl(deps.publicUrl, row.scope, row.id) : null,
    auto_adopted_at: autoAdoptedAt(deps.db, row),
  };
}

/** The entity with this id in the deps' scope; another scope → mismatch/not-allowed, unknown → not-found. */
export function requireEntity(deps: GraphDeps, id: string): EntityRow {
  const scope = scopeOfEntityId(id);
  if (scope === null) throw new GraphError({ error: "not-found", remedy: REMEDY.notFound, next: resolveNext() });
  assertInScope(deps, scope);
  const row = loadEntity(deps.db, id);
  if (row === undefined) throw new GraphError({ error: "not-found", remedy: REMEDY.notFound, next: resolveNext() });
  return row;
}

/** For a write to this entity, also as a parent: a tombstone answers `redacted` before any write (docs/redaction.md 3.4). */
export function refuseRedacted(deps: Pick<GraphDeps, "db">, target: string): void {
  if (tombstoneOf(deps.db, target) !== undefined) throw new GraphError({ error: "redacted", remedy: REMEDY.redacted, next: [] });
}

export function resolveNext(): Next[] {
  return [{ tool: "entity_resolve", why: "find the current id by name" }];
}

export interface VersionOut {
  version: number;
  change: string;
  parent_path: string[];
  status: EntityStatus;
  channel: string;
  changed_at: string;
  reason: string;
  reviewed: boolean;
  auto_adopted: boolean;
}

export interface EntityPathResult extends Guidance {
  entity: EntityOut;
  versions: VersionOut[];
  /** The identifiers it holds now; a redacted one is left out (docs/memory.md §4). */
  identifiers: Identifier[];
  /** Given up in a merge: what it stands for now, else null. */
  merged_into: string | null;
}

/** What `entity_path` and `GET /v1/entities/:id` answer: a redacted entity reads as `Redacted` (docs/redaction.md 5.6). */
export function readEntityPath(deps: GraphDeps, input: { id: string }): EntityPathResult | Redacted {
  return redactedRead(deps.db, entityRef(requireEntity(deps, input.id).id)) ?? entityPath(deps, input);
}

/** `entity_path`: full path, status and every version with the path of its parent. */
export function entityPath(deps: GraphDeps, input: { id: string }): EntityPathResult {
  const row = requireEntity(deps, input.id);
  const versions = deps.db
    .prepare(
      `SELECT v.version, v.change, v.parent_id, v.status, v.channel, v.changed_at, v.reason,
              EXISTS (SELECT 1 FROM review r WHERE r.target = 'entity/' || v.id || '@' || v.version) AS reviewed,
              EXISTS (SELECT 1 FROM structure_adoption s WHERE s.target = 'entity/' || v.id || '@' || v.version) AS auto_adopted
         FROM entity_version v WHERE v.id = ? ORDER BY v.version`,
    )
    .all(row.id) as (Omit<VersionOut, "parent_path" | "reviewed" | "auto_adopted"> & { parent_id: string | null; reviewed: number; auto_adopted: number })[];
  const path = pathOf(deps.db, row.id);
  const entity = toEntityOut(deps, row);
  const current = currentEntity(deps.db, row.id);
  const next: Next[] = [{ tool: "link_propose", why: "file the item there" }];
  if (entity.children > 0) next.push({ tool: "entity_tree", why: "see what lies below" });
  return {
    path,
    next,
    entity,
    versions: versions.map((v) => ({
      version: v.version,
      change: v.change,
      parent_path: v.parent_id === null ? [] : pathNames(deps.db, v.parent_id),
      status: v.status,
      channel: v.channel,
      changed_at: v.changed_at,
      reason: v.reason,
      reviewed: v.reviewed === 1,
      auto_adopted: v.auto_adopted === 1,
    })),
    identifiers: activeOf(deps.db, row.id).filter(hasValue).map(toIdentifier),
    merged_into: current.id === row.id ? null : entityRef(current.id),
  };
}
