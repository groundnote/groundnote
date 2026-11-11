import type { Db } from "../db/connection.js";
import type { Candidate } from "../graph/errors.js";
import { entityRef, linkRef, parseEndpoint } from "../graph/ids.js";
import { normalize } from "../graph/normalize.js";
import { adoptedVersions, aliasesOf, isSettled, loadEntity, pathNames, pendingVersions, type EntityStatus } from "../graph/read.js";
import { DUPLICATE_SCORE, findCandidates } from "../graph/resolve.js";
import { detectInjectionSignals } from "../security/injection-signals.js";
import { hasUnusualCharacter } from "../text/skeleton.js";
import { unsettledEnds } from "./policy/classify.js";

/*
 * Reads of "Structure changes" (docs/graph.md §12): agent versions after the latest approval
 * version without a review, and proposed links without a review. Nothing here writes.
 */

/** Why an item waits: the newest classification of its current version or link; empty before migration 0007. */
export interface Waits {
  exceptions: string[];
  reasons: string[];
}

function waitsOf(db: Db, target: string): Waits {
  const row = db
    .prepare("SELECT exceptions, reasons FROM structure_classification WHERE target = ? ORDER BY id DESC LIMIT 1")
    .get(target) as { exceptions: string; reasons: string } | undefined;
  return row === undefined ? { exceptions: [], reasons: [] } : { exceptions: JSON.parse(row.exceptions) as string[], reasons: JSON.parse(row.reasons) as string[] };
}

export interface PendingChange {
  version: number;
  change: "create" | "move" | "update";
  channel: "mcp" | "api";
  changedBy: string;
  changedAt: string;
  reason: string;
  evidence: string | null;
  /** Names from the top, the entity itself last, before and after this version. */
  pathBefore: string[] | null;
  pathAfter: string[];
  nameBefore: string | null;
  name: string;
  aliasesAdded: string[];
  aliasesRemoved: string[];
}

export interface PendingEntity {
  kind: "entity";
  id: string;
  type: string;
  name: string;
  aliases: string[];
  status: EntityStatus;
  /** The current version: what a review form names as its target. */
  version: number;
  path: string[];
  /** Entities that move along with it, itself included. */
  subtreeSize: number;
  /** Live direct children: a revert of a create or an archive without cascade is refused while > 0. */
  children: number;
  changes: PendingChange[];
  /** Similar entities of the same type: what a forced create overrode, or a duplicate made since. */
  candidates: Candidate[];
  latestAt: string;
  waits: Waits;
  parentId: string | null;
  /** Adoptions no person looked at that a yes here takes over (§8). */
  adoptionsTaken: number;
  /** The parent is `active` or adopted: this entity can be confirmed on its own. */
  parentSettled: boolean;
  /** The name or an alias holds a letter not known to read as Latin, a mix of scripts included: it may imitate another name. */
  unusualCharacters: boolean;
}

export interface LinkEnd {
  ref: string;
  kind: "entity" | "rule" | "note" | "source" | "attachment" | "unknown";
  /** Entity path, rule statement, source title or file name. */
  text: string;
}

export interface PendingLink {
  kind: "link";
  id: string;
  type: string;
  /** Null for a link that follows a proposal (D416). */
  confidence: number | null;
  /** Reason and evidence are the quote of the proposal, not text an assistant wrote (D416). */
  followsProposal: boolean;
  reason: string;
  evidence: string | null;
  createdBy: string;
  createdAt: string;
  from: LinkEnd;
  to: LinkEnd;
  latestAt: string;
  waits: Waits;
  /** Ends that still wait for a person or the policy (`end-unconfirmed`); empty when both stand. */
  unsettledEnds: string[];
}

export type PendingItem = PendingEntity | PendingLink;

interface VersionRow {
  version: number;
  name: string;
  aliases: string;
  parent_id: string | null;
  change: string;
  channel: string;
  changed_by: string;
  changed_at: string;
  reason: string;
  evidence: string | null;
}

function placeOf(db: Db, parentId: string | null, name: string): string[] {
  return [...(parentId === null ? [] : pathNames(db, parentId)), name];
}

function changeOf(db: Db, row: VersionRow, before: VersionRow | undefined): PendingChange {
  const was = before === undefined ? [] : aliasesOf(before);
  const now = aliasesOf(row);
  return {
    version: row.version,
    change: row.change as PendingChange["change"],
    channel: row.channel as PendingChange["channel"],
    changedBy: row.changed_by,
    changedAt: row.changed_at,
    reason: row.reason,
    evidence: row.evidence,
    pathBefore: before === undefined ? null : placeOf(db, before.parent_id, before.name),
    pathAfter: placeOf(db, row.parent_id, row.name),
    nameBefore: before === undefined ? null : before.name,
    name: row.name,
    aliasesAdded: now.filter((a) => !was.includes(a)),
    aliasesRemoved: was.filter((a) => !now.includes(a)),
  };
}

function pendingEntity(db: Db, id: string, versions: readonly number[]): PendingEntity {
  const entity = loadEntity(db, id);
  if (entity === undefined) throw new Error(`entity ${id} vanished`);
  const rows = db
    .prepare(
      `SELECT version, name, aliases, parent_id, change, channel, changed_by, changed_at, reason, evidence
         FROM entity_version WHERE id = ? ORDER BY version`,
    )
    .all(id) as VersionRow[];
  const changes = versions.map((v) => {
    const row = rows[v - 1];
    if (row === undefined) throw new Error(`version ${String(v)} of ${id} is missing`);
    return changeOf(db, row, rows[v - 2]);
  });
  const sizes = db
    .prepare(
      `SELECT count(*) AS size,
              sum(CASE WHEN c.depth = 1 AND k.status <> 'archived' THEN 1 ELSE 0 END) AS children
         FROM entity_closure c JOIN entity_current k ON k.id = c.descendant_id WHERE c.ancestor_id = ?`,
    )
    .get(id) as { size: number; children: number | null };
  const aliases = aliasesOf(entity);
  const parent = entity.parent_id === null ? undefined : loadEntity(db, entity.parent_id);
  const exclude = new Set([id]);
  const best = new Map<string, Candidate>();
  for (const name of [entity.name, ...aliases]) {
    for (const c of findCandidates(db, normalize(name), { type: entity.type, exclude, minScore: DUPLICATE_SCORE })) {
      if ((best.get(c.id)?.score ?? -1) < c.score) best.set(c.id, c);
    }
  }
  return {
    kind: "entity",
    id,
    type: entity.type,
    name: entity.name,
    aliases,
    status: entity.status,
    version: entity.version,
    path: pathNames(db, id),
    subtreeSize: sizes.size,
    children: sizes.children ?? 0,
    changes,
    candidates: [...best.values()].sort((a, b) => b.score - a.score).slice(0, 5),
    latestAt: changes.at(-1)?.changedAt ?? entity.changed_at,
    waits: waitsOf(db, entityRef(id, versions.at(-1) ?? entity.version)),
    parentId: entity.parent_id,
    parentSettled: parent === undefined || isSettled(db, parent),
    adoptionsTaken: adoptedVersions(db, id).length,
    unusualCharacters: [entity.name, ...aliases].some((name) => hasUnusualCharacter(name)),
  };
}

function endOf(db: Db, ref: string): LinkEnd {
  const endpoint = parseEndpoint(ref);
  switch (endpoint?.kind) {
    case "entity": {
      const path = pathNames(db, endpoint.id);
      return { ref, kind: "entity", text: path.length === 0 ? endpoint.id : path.join(" › ") };
    }
    case "rule": {
      const rule = db.prepare("SELECT kind, statement FROM current_version WHERE rule_id = ?").get(endpoint.id) as
        | { kind: "rule" | "note"; statement: string }
        | undefined;
      return rule === undefined ? { ref, kind: "unknown", text: ref } : { ref, kind: rule.kind, text: rule.statement };
    }
    case "source": {
      const source = db.prepare("SELECT title FROM current_source WHERE id = ?").get(endpoint.sourceId) as { title: string | null } | undefined;
      return { ref, kind: "source", text: source?.title ?? endpoint.sourceId };
    }
    case "attachment": {
      const file = db.prepare("SELECT filename FROM current_source_attachment WHERE source_id = ? AND n = ?").get(endpoint.sourceId, endpoint.n) as
        | { filename: string }
        | undefined;
      return { ref, kind: "attachment", text: file?.filename ?? ref };
    }
    case undefined:
      return { ref, kind: "unknown", text: ref };
  }
}

/**
 * Proposed links without a review; with `of`, only those of that type touching that ref. A link to a
 * rejected rule falls away with it: nothing is left to decide (it stays in the history).
 */
function pendingLinks(db: Db, of?: { ref: string; type: string }): PendingLink[] {
  const rows = db
    .prepare(
      `SELECT l.id, l.from_ref, l.to_ref, l.type, l.confidence, l.follows_proposal, l.reason, l.evidence, l.created_by, l.created_at FROM link l
        WHERE l.origin = 'proposed' AND l.valid_to IS NULL
          AND NOT EXISTS (SELECT 1 FROM review r WHERE r.target = 'link/' || l.id)
          AND NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'link/' || l.id)
          AND NOT EXISTS (SELECT 1 FROM structure_adoption s WHERE s.target = 'link/' || l.id)
          AND NOT EXISTS (SELECT 1 FROM current_version cv WHERE cv.status = 'rejected' AND 'rule/' || cv.rule_id IN (l.from_ref, l.to_ref))
          AND (@ref IS NULL OR (l.type = @type AND @ref IN (l.from_ref, l.to_ref)))
        ORDER BY l.created_at DESC, l.id DESC`,
    )
    .all({ ref: of?.ref ?? null, type: of?.type ?? null }) as {
    id: string;
    from_ref: string;
    to_ref: string;
    type: string;
    confidence: number | null;
    follows_proposal: 0 | 1;
    reason: string;
    evidence: string | null;
    created_by: string;
    created_at: string;
  }[];
  return rows.map((row) => ({
    kind: "link",
    id: row.id,
    type: row.type,
    confidence: row.confidence,
    followsProposal: row.follows_proposal === 1,
    reason: row.reason,
    evidence: row.evidence,
    createdBy: row.created_by,
    createdAt: row.created_at,
    from: endOf(db, row.from_ref),
    to: endOf(db, row.to_ref),
    latestAt: row.created_at,
    waits: waitsOf(db, linkRef(row.id)),
    unsettledEnds: unsettledEnds(db, row.from_ref, row.to_ref),
  }));
}

/** Every pending item of the scope, newest first. */
export function pendingStructure(db: Db): PendingItem[] {
  const ids = db
    .prepare(
      `SELECT DISTINCT v.id FROM entity_version v JOIN entity_current k ON k.id = v.id
        WHERE v.channel <> 'approval' AND k.status <> 'archived'
          AND NOT EXISTS (SELECT 1 FROM review r WHERE r.target = 'entity/' || v.id || '@' || v.version)
          AND NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'entity/' || v.id)`,
    )
    .all() as { id: string }[];
  const entities = ids.flatMap(({ id }) => {
    const versions = pendingVersions(db, id);
    return versions.length === 0 ? [] : [pendingEntity(db, id, versions)];
  });
  const items: PendingItem[] = [...entities, ...pendingLinks(db)];
  return items.sort((a, b) => (a.latestAt < b.latestAt ? 1 : a.latestAt > b.latestAt ? -1 : a.id < b.id ? 1 : -1));
}

/** G8: the rule's pending `concerns` links, for its approval page. */
export function pendingConcerns(db: Db, ruleId: string): PendingLink[] {
  return pendingLinks(db, { ref: `rule/${ruleId}`, type: "concerns" });
}

export interface StructureSummary {
  entities: number;
  links: number;
  newest: PendingItem[];
}

/** For the overview page: counts and the newest five. */
export function structureSummary(db: Db): StructureSummary {
  const items = pendingStructure(db);
  return {
    entities: items.filter((i) => i.kind === "entity").length,
    links: items.filter((i) => i.kind === "link").length,
    newest: items.slice(0, 5),
  };
}

/** Shown with their reason, but no reason to look twice: the form itself is the look (§9). */
const NOT_FLAGGING: ReadonlySet<string> = new Set(["parent-unconfirmed", "end-unconfirmed"]);

/** A pending item with something a person should look at: not preselected in a bulk form (§9). */
export function isFlagged(item: PendingItem): boolean {
  const texts =
    item.kind === "entity"
      ? [item.name, ...item.aliases, ...item.changes.flatMap((c) => [c.reason, c.evidence ?? ""])]
      : [item.reason, item.evidence ?? "", item.from.text, item.to.text];
  return (
    item.waits.exceptions.some((e) => !NOT_FLAGGING.has(e)) ||
    (item.kind === "entity" && (item.candidates.length > 0 || item.unusualCharacters)) ||
    texts.some((text) => detectInjectionSignals(text).length > 0)
  );
}

function sourceOfEndpoint(db: Db, ref: string | null): string | null {
  if (ref === null) return null;
  const endpoint = parseEndpoint(ref);
  switch (endpoint?.kind) {
    case "source":
    case "attachment":
      return endpoint.sourceId;
    case "rule": {
      const row = db.prepare("SELECT source_id FROM current_version WHERE rule_id = ?").get(endpoint.id) as { source_id: string } | undefined;
      return row?.source_id ?? null;
    }
    default:
      return null;
  }
}

function sourceOfEntity(db: Db, entity: PendingEntity): string | null {
  for (const change of entity.changes) {
    const named = sourceOfEndpoint(db, change.evidence);
    if (named !== null) return named;
  }
  const ref = `entity/${entity.id}`;
  const links = db
    .prepare("SELECT from_ref, to_ref FROM link WHERE from_ref = ? OR to_ref = ? ORDER BY seq")
    .all(ref, ref) as { from_ref: string; to_ref: string }[];
  for (const link of links) {
    const found = sourceOfEndpoint(db, link.from_ref === ref ? link.to_ref : link.from_ref);
    if (found !== null) return found;
  }
  return null;
}

export interface SourceGroup {
  /** `null`: nothing names a source. */
  sourceId: string | null;
  title: string | null;
  occurredAt: string | null;
  /** Parents before children, then links. */
  items: PendingItem[];
}

/** Only an entity end can be ticked in the same form; a rule end waits for its own decision. */
function tickedEntity(ticked: ReadonlySet<string>, ref: string): boolean {
  const end = parseEndpoint(ref);
  return end?.kind === "entity" && ticked.has(end.id);
}

/**
 * Ids a bulk form ticks: not flagged, an entity only if its parent is settled or ticked in this or an
 * earlier form, so that the forms as shown are never refused with `parent-unconfirmed`, and a link only if
 * each end that waits is an entity ticked before it: a person confirms the end first, as for a child. An entity `held`
 * names is never ticked: bulk would refuse it with `name-unconfirmed` (architecture.md §16.4, §16.13 3c).
 */
export function preselected(groups: readonly SourceGroup[], held: (id: string) => boolean = () => false): ReadonlySet<string> {
  const ticked = new Set<string>();
  for (const group of groups) {
    for (const item of group.items) {
      if (isFlagged(item)) continue;
      if (item.kind === "entity" && held(item.id)) continue;
      if (item.kind === "entity" && !item.parentSettled && (item.parentId === null || !ticked.has(item.parentId))) continue;
      if (item.kind === "link" && !item.unsettledEnds.every((end) => tickedEntity(ticked, end))) continue;
      ticked.add(item.id);
    }
  }
  return ticked;
}

/** §9: pending items per source, oldest source first, the group without a source last. */
export function groupBySource(db: Db, items: readonly PendingItem[]): SourceGroup[] {
  const groups = new Map<string | null, PendingItem[]>();
  for (const item of items) {
    const key = item.kind === "entity" ? sourceOfEntity(db, item) : (sourceOfEndpoint(db, item.from.ref) ?? sourceOfEndpoint(db, item.to.ref));
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const rank = (item: PendingItem): number => (item.kind === "entity" ? item.path.length : Number.MAX_SAFE_INTEGER);
  const out = [...groups.entries()].map(([sourceId, members]): SourceGroup => {
    const source = sourceId === null ? undefined : (db.prepare("SELECT title, occurred_at FROM source WHERE id = ?").get(sourceId) as { title: string | null; occurred_at: string } | undefined);
    return { sourceId, title: source?.title ?? null, occurredAt: source?.occurred_at ?? null, items: [...members].sort((a, b) => rank(a) - rank(b)) };
  });
  return out.sort((a, b) => {
    if (a.occurredAt === null || b.occurredAt === null) return Number(a.occurredAt === null) - Number(b.occurredAt === null);
    return a.occurredAt < b.occurredAt ? -1 : a.occurredAt > b.occurredAt ? 1 : 0;
  });
}

export interface OpenMoveRequest {
  id: string;
  entityId: string;
  name: string;
  /** Counted now, not when it was requested: what the person is asked about. */
  subtreeSize: number;
  /** Adoptions no person looked at that a yes here takes over (§8). */
  adoptionsTaken: number;
  /** The entity left the place the request was made from, or was archived: it can only be declined. */
  stale: boolean;
  /** Something of the entity still waits: decide that first. */
  entityPending: boolean;
  pathBefore: string[];
  pathAfter: string[];
  reason: string;
  requestedBy: string;
  requestedAt: string;
}

/** §5: open requests, oldest first. */
export function openMoveRequests(db: Db): OpenMoveRequest[] {
  const rows = db
    .prepare("SELECT id, entity_id, from_parent, to_parent, reason, requested_by, requested_at FROM move_request q WHERE status = 'open' AND NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'entity/' || q.entity_id) ORDER BY seq")
    .all() as { id: string; entity_id: string; from_parent: string | null; to_parent: string | null; reason: string; requested_by: string; requested_at: string }[];
  return rows.map((row) => {
    const before = pathNames(db, row.entity_id);
    const name = before.at(-1) ?? row.entity_id;
    const entity = loadEntity(db, row.entity_id);
    return {
      id: row.id,
      entityId: row.entity_id,
      name,
      subtreeSize: (db.prepare("SELECT count(*) AS size FROM entity_closure WHERE ancestor_id = ?").get(row.entity_id) as { size: number }).size,
      adoptionsTaken: adoptedVersions(db, row.entity_id).length,
      stale: entity?.parent_id !== row.from_parent || entity.status === "archived",
      entityPending: pendingVersions(db, row.entity_id).length > 0,
      pathBefore: before,
      pathAfter: [...(row.to_parent === null ? [] : pathNames(db, row.to_parent)), name],
      reason: row.reason,
      requestedBy: row.requested_by,
      requestedAt: row.requested_at,
    };
  });
}
