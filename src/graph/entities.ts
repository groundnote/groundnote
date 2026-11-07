import { nextSeq } from "../domain/redacted.js";
import { holdsNul } from "../domain/nul.js";
import { dayInZone } from "../domain/time.js";
import { assertInScope, validationError, type GraphWriteDeps } from "./deps.js";
import { GraphError, REMEDY, type Candidate, type Next, type PathStep } from "./errors.js";
import { addToClosure, moveInClosure } from "./closure.js";
import { writeEntityFts } from "./fts.js";
import { entityId, parseEndpoint } from "./ids.js";
import { endpointExists } from "./links.js";
import { normalize, uniqueKey } from "./normalize.js";
import { DUPLICATE_SCORE, findCandidates } from "./resolve.js";
import {
  aliasesOf,
  levelOf,
  loadEntity,
  pathNames,
  pathOf,
  refuseRedacted,
  requireEntity,
  toEntityOut,
  type EntityOut,
  type EntityRow,
  type Guidance,
} from "./read.js";

export const MAX_ALIASES = 20;

export interface CreateInput {
  type: string;
  name: string;
  aliases?: readonly string[] | undefined;
  parent_id: string | null;
  evidence?: string | undefined;
  force?: boolean | undefined;
  reason?: string | undefined;
}

export interface CreateResult extends Guidance {
  entity: EntityOut;
  overridden: Candidate[];
}

export interface MoveInput {
  id: string;
  parent_id: string | null;
  reason: string;
}

export interface MoveResult extends Guidance {
  moved: boolean;
  entity: EntityOut;
  previous_path: PathStep[];
  subtree_size: number;
}

export interface UpdateInput {
  id: string;
  name?: string | undefined;
  aliases_add?: readonly string[] | undefined;
  aliases_remove?: readonly string[] | undefined;
  reason: string;
  force?: boolean | undefined;
}

export interface UpdateResult extends Guidance {
  updated: boolean;
  entity: EntityOut;
  overridden: Candidate[];
}

function notArchived(deps: GraphWriteDeps, row: EntityRow): void {
  if (row.status !== "archived") return;
  throw new GraphError({
    error: "reference-unknown",
    remedy: REMEDY.archived(`entity/${row.id}`, deps.scope),
    next: [{ tool: "entity_resolve", why: "find the current entity" }],
  });
}

/** A parent in this scope that exists and is not archived; null stays null (top level). */
function requireParent(deps: GraphWriteDeps, parentId: string | null): EntityRow | null {
  if (parentId === null) return null;
  const ref = `entity/${parentId}`;
  const endpoint = parseEndpoint(ref);
  if (endpoint?.kind !== "entity") throw validationError("parent_id is no entity id");
  assertInScope(deps, endpoint.scope);
  const parent = loadEntity(deps.db, parentId);
  if (parent === undefined) {
    throw new GraphError({
      error: "reference-unknown",
      remedy: REMEDY.referenceUnknown(ref, deps.scope),
      next: [{ tool: "entity_resolve", why: "find the parent" }],
    });
  }
  refuseRedacted(deps, ref);
  if (parent.status === "archived") {
    throw new GraphError({
      error: "parent-archived",
      remedy: REMEDY.parentArchived,
      next: [{ tool: "entity_tree", why: "find an active parent" }],
    });
  }
  return parent;
}

function depthLimit(limit: number): GraphError {
  return new GraphError({
    error: "depth-limit",
    remedy: REMEDY.maxDepth(limit),
    next: [{ tool: "entity_tree", why: "find a higher parent" }],
    limit,
  });
}

/** Without `read` the refusal names nothing: `entity_create` must not stand in for `entity_resolve` (D133). */
function shown(deps: GraphWriteDeps, candidates: Candidate[]): Candidate[] {
  return deps.actor.canRead ? candidates : [];
}

/** A write that changes nothing answers with the entity and leaves no version, so it would read for a grant without `read`. */
function refuseEmptyWrite(deps: GraphWriteDeps): void {
  if (!deps.actor.canRead) throw new GraphError({ error: "validation-failed", remedy: REMEDY.unchanged, next: [], message: "this changes nothing" });
}

function refuseNul(input: object): void {
  if (holdsNul(input)) throw validationError("text must not contain a NUL character");
}

function duplicate(deps: GraphWriteDeps, found: Candidate[], [seen, unseen]: readonly [string, string] = [REMEDY.duplicate, REMEDY.duplicateUnseen]): GraphError {
  const candidates = shown(deps, found);
  const first = candidates[0];
  return new GraphError({
    error: "duplicate-candidate",
    remedy: deps.actor.canRead ? seen : unseen,
    next: first === undefined ? [] : [{ tool: "entity_path", why: `check ${first.id}` }],
    candidates,
  });
}

/** Same parent, same type, same `uniqueKey`, among live current versions: no `force` overrides this. */
function literalDuplicates(deps: GraphWriteDeps, parentId: string | null, type: string, name: string, self?: string): Candidate[] {
  const rows = deps.db
    .prepare(
      `SELECT e.seq, e.scope, e.created_by, k.* FROM entity e JOIN entity_current k ON k.id = e.id
        WHERE k.parent_id IS ? AND k.type = ? AND k.status <> 'archived'`,
    )
    .all(parentId, type) as EntityRow[];
  const wanted = uniqueKey(name);
  return rows
    .filter((row) => row.id !== self && uniqueKey(row.name) === wanted)
    .map((row) => ({
      id: row.id,
      name: row.name,
      type: row.type,
      status: row.status,
      aliases: aliasesOf(row),
      path: pathNames(deps.db, row.id),
      score: 1,
      match: "exact" as const,
    }));
}

/** Resolve with every name, same type, score ≥ 0.85; best per entity, at most five. */
function similarDuplicates(deps: GraphWriteDeps, type: string, names: readonly string[], self?: string): Candidate[] {
  const best = new Map<string, Candidate>();
  for (const name of names) {
    const key = normalize(name);
    if (key === "") continue;
    const exclude = new Set(self === undefined ? [] : [self]);
    for (const candidate of findCandidates(deps.db, key, { type, exclude, minScore: DUPLICATE_SCORE })) {
      const known = best.get(candidate.id);
      if (known === undefined || candidate.score > known.score) best.set(candidate.id, candidate);
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1)).slice(0, 5);
}

function checkForce(force: boolean | undefined, reason: string | undefined): void {
  if (force === true && (reason === undefined || reason.trim() === "")) {
    throw new GraphError({ error: "reason-missing", remedy: REMEDY.reasonMissing, next: [] });
  }
}

/** Evidence that is a ref must exist in the scope; free text and URLs pass. */
function checkEvidence(deps: GraphWriteDeps, evidence: string | undefined): void {
  if (evidence === undefined) return;
  const endpoint = parseEndpoint(evidence);
  if (endpoint === null) return;
  endpointExists(deps, endpoint);
}

function cleanAliases(aliases: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const alias of aliases.map((a) => a.trim())) {
    const key = normalize(alias);
    if (key === "" || seen.has(key)) continue;
    seen.add(key);
    out.push(alias);
  }
  if (out.length > MAX_ALIASES) throw validationError(`at most ${String(MAX_ALIASES)} aliases`);
  return out;
}

function givenReason(reason: string | undefined): string | null {
  const trimmed = reason?.trim();
  return trimmed === undefined || trimmed === "" ? null : trimmed;
}

function checkType(deps: GraphWriteDeps, type: string): void {
  if (!deps.graph.entity_types.includes(type)) {
    throw validationError(`type must be one of ${deps.graph.entity_types.join(", ")}`);
  }
}

function doneNext(parentId: string | null): Next[] {
  return [
    { tool: "link_propose", why: "file the item there" },
    { tool: "entity_tree", why: parentId === null ? "see the top level" : `see the children of ${parentId}` },
  ];
}

/**
 * `entity_create` (§4): checks in contract order, then one transaction (head, version 1, closure, FTS).
 * `twins`: the identity service only (D302). Two people may share a name, so a literal twin is created and
 * reported as overridden, which the structure policy flags `duplicate`, instead of being refused.
 */
export function createEntity(deps: GraphWriteDeps, input: CreateInput, options: { twins?: boolean } = {}): CreateResult {
  refuseNul(input);
  checkType(deps, input.type);
  checkForce(input.force, input.reason);
  const name = input.name.trim();
  const aliases = cleanAliases(input.aliases ?? []);
  const parent = requireParent(deps, input.parent_id);
  const level = parent === null ? 1 : levelOf(deps.db, parent.id) + 1;
  if (level > deps.graph.max_depth) throw depthLimit(deps.graph.max_depth);
  checkEvidence(deps, input.evidence);
  const literal = literalDuplicates(deps, input.parent_id, input.type, name);
  if (literal.length > 0 && options.twins !== true) throw duplicate(deps, literal);
  const similar = [...literal, ...similarDuplicates(deps, input.type, [name, ...aliases]).filter((c) => !literal.some((l) => l.id === c.id))];
  if (similar.length > 0 && input.force !== true) throw duplicate(deps, similar);

  const db = deps.db;
  const id = db.transaction(() => {
    const seq = nextSeq(db, "entity");
    const newId = entityId(deps.scope, seq);
    const at = deps.now.toISOString();
    db.prepare("INSERT INTO entity (seq, id, scope, created_at, created_by) VALUES (?, ?, ?, ?, ?)").run(
      seq,
      newId,
      deps.scope,
      at,
      deps.actor.channel === "api" ? "import" : "agent",
    );
    db.prepare(
      `INSERT INTO entity_version (id, version, type, name, aliases, parent_id, status, valid_from, valid_to,
         evidence, change, channel, changed_by, changed_at, reason)
       VALUES (@id, 1, @type, @name, @aliases, @parent, 'unconfirmed', @day, NULL, @evidence, 'create', @channel,
         @by, @at, @reason)`,
    ).run({
      id: newId,
      type: input.type,
      name,
      aliases: JSON.stringify(aliases),
      parent: input.parent_id,
      day: dayInZone(deps.now, deps.zone),
      evidence: input.evidence ?? null,
      channel: deps.actor.channel,
      by: deps.actor.grantId,
      at,
      reason: givenReason(input.reason) ?? `created via ${deps.actor.channel}`,
    });
    addToClosure(db, newId, input.parent_id);
    writeEntityFts(db, seq, name, aliases);
    return newId;
  })();
  const row = loadEntity(db, id);
  if (row === undefined) throw new Error(`entity ${id} vanished after its insert`);
  return {
    path: pathOf(db, id),
    next: doneNext(input.parent_id),
    entity: toEntityOut(deps, row),
    overridden: shown(deps, similar),
  };
}

/** Inserts the next agent version as a copy of the current one with the given changes. */
function writeVersion(
  deps: GraphWriteDeps,
  row: EntityRow,
  change: "move" | "update",
  values: { name: string; aliases: string[]; parent_id: string | null },
  reason: string,
): void {
  deps.db
    .prepare(
      `INSERT INTO entity_version (id, version, type, name, aliases, parent_id, status, valid_from, valid_to,
         evidence, change, channel, changed_by, changed_at, reason)
       SELECT id, version + 1, type, @name, @aliases, @parent, status, valid_from, valid_to,
         evidence, @change, @channel, @by, @at, @reason FROM entity_current WHERE id = @id`,
    )
    .run({
      id: row.id,
      name: values.name,
      aliases: JSON.stringify(values.aliases),
      parent: values.parent_id,
      change,
      channel: deps.actor.channel,
      by: deps.actor.grantId,
      at: deps.now.toISOString(),
      reason: reason.trim(),
    });
}

function subtreeStats(deps: GraphWriteDeps, id: string): { size: number; height: number } {
  return deps.db
    .prepare("SELECT count(*) AS size, max(depth) AS height FROM entity_closure WHERE ancestor_id = ?")
    .get(id) as { size: number; height: number };
}

export interface MovePlan {
  row: EntityRow;
  previousPath: PathStep[];
  subtreeSize: number;
  /** The entity already sits under this parent: nothing to do. */
  noop: boolean;
}

/** Every check of `entity_move` (§4), without writing: the policy decides on a large move after them. */
export function planMove(deps: GraphWriteDeps, input: MoveInput): MovePlan {
  refuseNul(input);
  if (input.reason.trim() === "") throw new GraphError({ error: "reason-missing", remedy: REMEDY.reasonMissing, next: [] });
  const row = requireEntity(deps, input.id);
  refuseRedacted(deps, `entity/${row.id}`);
  notArchived(deps, row);
  const previousPath = pathOf(deps.db, row.id);
  const stats = subtreeStats(deps, row.id);
  if (input.parent_id === row.parent_id) {
    refuseEmptyWrite(deps);
    return { row, previousPath, subtreeSize: stats.size, noop: true };
  }
  const parent = requireParent(deps, input.parent_id);
  if (parent !== null) {
    const inside = deps.db
      .prepare("SELECT 1 AS hit FROM entity_closure WHERE ancestor_id = ? AND descendant_id = ?")
      .get(row.id, parent.id);
    if (inside !== undefined) {
      if (!deps.actor.canRead) throw new GraphError({ error: "cycle", remedy: REMEDY.cycleUnseen(parent.id, row.id), next: [] });
      throw new GraphError({
        error: "cycle",
        remedy: REMEDY.cycle(parent.id, row.id),
        next: [{ tool: "entity_path", why: `check ${parent.id}` }],
        paths: { entity: previousPath, target: pathOf(deps.db, parent.id) },
      });
    }
  }
  const parentLevel = parent === null ? 0 : levelOf(deps.db, parent.id);
  if (parentLevel + 1 + stats.height > deps.graph.max_depth) throw depthLimit(deps.graph.max_depth);
  const literal = literalDuplicates(deps, input.parent_id, row.type, row.name, row.id);
  if (literal.length > 0) throw duplicate(deps, literal, [REMEDY.duplicateMove, REMEDY.duplicateUnseenMove]);
  return { row, previousPath, subtreeSize: stats.size, noop: false };
}

/** `entity_move` (§4): re-parent with the subtree as a new version; cycles refused in code first. */
export function moveEntity(deps: GraphWriteDeps, input: MoveInput): MoveResult {
  const { row, previousPath, subtreeSize, noop } = planMove(deps, input);
  if (noop) {
    return {
      path: previousPath,
      next: doneNext(row.parent_id),
      moved: false,
      entity: toEntityOut(deps, row),
      previous_path: previousPath,
      subtree_size: subtreeSize,
    };
  }

  deps.db.transaction(() => {
    writeVersion(deps, row, "move", { name: row.name, aliases: aliasesOf(row), parent_id: input.parent_id }, input.reason);
    moveInClosure(deps.db, row.id, input.parent_id);
  })();
  const moved = loadEntity(deps.db, row.id);
  if (moved === undefined) throw new Error(`entity ${row.id} vanished after its move`);
  return {
    path: pathOf(deps.db, row.id),
    next: doneNext(input.parent_id),
    moved: true,
    entity: toEntityOut(deps, moved),
    previous_path: previousPath,
    subtree_size: subtreeSize,
  };
}

/** `entity_update`: rename and add/remove aliases as an agent version. */
export function updateEntity(deps: GraphWriteDeps, input: UpdateInput): UpdateResult {
  refuseNul(input);
  if (input.reason.trim() === "") throw new GraphError({ error: "reason-missing", remedy: REMEDY.reasonMissing, next: [] });
  checkForce(input.force, input.reason);
  const row = requireEntity(deps, input.id);
  refuseRedacted(deps, `entity/${row.id}`);
  notArchived(deps, row);
  const name = input.name?.trim() ?? row.name;
  const removeKeys = new Set((input.aliases_remove ?? []).map(normalize));
  const current = aliasesOf(row);
  const currentKeys = new Set(current.map(normalize));
  const missing = [...removeKeys].filter((key) => !currentKeys.has(key));
  if (missing.length > 0) throw validationError("aliases_remove names an alias the entity does not have");
  const kept = current.filter((alias) => !removeKeys.has(normalize(alias)));
  const keptKeys = new Set(kept.map(normalize));
  const added = cleanAliases(input.aliases_add ?? []).filter((alias) => !keptKeys.has(normalize(alias)));
  const aliases = cleanAliases([...kept, ...added]);
  const renamed = name !== row.name;
  const unchanged = !renamed && JSON.stringify(aliases) === JSON.stringify(current);
  const result = (updated: boolean, entityRow: EntityRow, overridden: Candidate[]): UpdateResult => ({
    path: pathOf(deps.db, entityRow.id),
    next: [{ tool: "entity_path", why: "check the entity" }],
    updated,
    entity: toEntityOut(deps, entityRow),
    overridden,
  });
  if (unchanged) {
    refuseEmptyWrite(deps);
    return result(false, row, []);
  }

  if (renamed) {
    const literal = literalDuplicates(deps, row.parent_id, row.type, name, row.id);
    if (literal.length > 0) throw duplicate(deps, literal);
  }
  const similar = similarDuplicates(deps, row.type, [...(renamed ? [name] : []), ...added], row.id);
  if (similar.length > 0 && input.force !== true) throw duplicate(deps, similar);

  deps.db.transaction(() => {
    writeVersion(deps, row, "update", { name, aliases, parent_id: row.parent_id }, input.reason);
    writeEntityFts(deps.db, row.seq, name, aliases);
  })();
  const updated = loadEntity(deps.db, row.id);
  if (updated === undefined) throw new Error(`entity ${row.id} vanished after its update`);
  return result(true, updated, shown(deps, similar));
}
