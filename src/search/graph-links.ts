import type { Db } from "../db/connection.js";
import { entityRef, parseEndpoint } from "../graph/ids.js";
import type { LinkType } from "../graph/link-types.js";
import { countsInBundles, openOn, type LinkOut } from "../graph/links.js";
import { ancestorIds, loadEntity } from "../graph/read.js";

/** Link types that tie a rule to an entity (docs/graph.md §11, `entity` group and `head.entities`). */
export const ENTITY_LINK_TYPES: readonly LinkType[] = ["concerns", "belongs_to", "mentions"];

/** What the graph part of a bundle looks at: one scope, the target day and the G5 minimum. */
export interface GraphView {
  scope: string;
  zone: string;
  /** `as_of` or today in the zone. */
  day: string;
  /** `graph.proposed_min_confidence`; null: only confirmed proposals count. */
  minConfidence: number | null;
}

/** A counted link (G5) seen from one end: the other end and whether it still awaits a person. */
export interface CountedLink {
  link: LinkOut;
  other: string;
  proposed: boolean;
}

export interface LinkedEntity extends CountedLink {
  id: string;
}

interface LinkRow extends Omit<LinkOut, "status"> {
  id: string;
  created_at: string;
  verdict: "confirm" | "reject" | "revert" | null;
  adopted_at: string | null;
}

const SELECT = `SELECT l.id, l.from_ref, l.to_ref, l.type, l.origin, l.confidence, l.reason, l.evidence,
  l.valid_from, l.valid_to, l.created_at,
  (SELECT r.verdict FROM review r WHERE r.target = 'link/' || l.id) AS verdict,
  (SELECT s.decided_at FROM structure_adoption s WHERE s.target = 'link/' || l.id) AS adopted_at
  FROM link l WHERE l.from_ref = @ref OR l.to_ref = @ref ORDER BY l.seq`;

function status(row: LinkRow): LinkOut["status"] {
  if (row.origin !== "proposed") return "confirmed";
  if (row.verdict === "confirm") return "confirmed";
  if (row.verdict === "reject") return "rejected";
  return row.adopted_at !== null ? "confirmed" : "proposed";
}

/** Stored links of `ref` with one of `types` that count in bundles on the target day. */
export function countedLinks(db: Db, ref: string, types: readonly LinkType[], view: GraphView): CountedLink[] {
  const rows = db.prepare(SELECT).all({ ref }) as LinkRow[];
  const out: CountedLink[] = [];
  for (const row of rows) {
    if (!types.includes(row.type)) continue;
    const link: LinkOut = {
      id: row.id,
      from_ref: row.from_ref,
      to_ref: row.to_ref,
      type: row.type,
      origin: row.origin,
      confidence: row.confidence,
      status: status(row),
      reason: row.reason,
      evidence: row.evidence,
      valid_from: row.valid_from,
      valid_to: row.valid_to,
      created_at: row.created_at,
      auto_adopted_at: row.verdict === null ? row.adopted_at : null,
    };
    if (!openOn(link, view.day, view.zone) || !countsInBundles(link, view.minConfidence)) continue;
    out.push({ link, other: link.from_ref === ref ? link.to_ref : link.from_ref, proposed: link.status === "proposed" });
  }
  return out;
}

/** Not proposed first, then higher confidence (none = person or code, highest), then newest. */
export function byStrength(a: CountedLink, b: CountedLink): number {
  if (a.proposed !== b.proposed) return a.proposed ? 1 : -1;
  const confidence = (b.link.confidence ?? 1) - (a.link.confidence ?? 1);
  if (confidence !== 0) return confidence;
  return b.link.valid_from.localeCompare(a.link.valid_from);
}

/** Entities of this scope, not archived, that a counted `concerns`/`belongs_to`/`mentions` link ties to the rule; strongest link per entity. */
export function linkedEntities(db: Db, ruleId: string, view: GraphView): LinkedEntity[] {
  const best = new Map<string, LinkedEntity>();
  for (const counted of countedLinks(db, `rule/${ruleId}`, ENTITY_LINK_TYPES, view).sort(byStrength)) {
    const end = parseEndpoint(counted.other);
    if (end?.kind !== "entity" || end.scope !== view.scope || best.has(end.id)) continue;
    const entity = loadEntity(db, end.id);
    if (entity === undefined || entity.status === "archived") continue;
    best.set(end.id, { ...counted, id: end.id });
  }
  return [...best.values()];
}

/** Rules of this scope with a counted entity link to one of `entityIds`; per rule, whether every such link is still proposed. */
export function rulesLinkedTo(db: Db, entityIds: ReadonlySet<string>, view: GraphView): Map<string, CountedLink> {
  const rules = new Map<string, CountedLink>();
  for (const id of entityIds) {
    for (const counted of countedLinks(db, entityRef(id), ENTITY_LINK_TYPES, view)) {
      const end = parseEndpoint(counted.other);
      if (end?.kind !== "rule" || end.scope !== view.scope) continue;
      const seen = rules.get(end.id);
      if (seen === undefined || byStrength(counted, seen) < 0) rules.set(end.id, counted);
    }
  }
  return rules;
}

/** Rules of this scope linked to the rule by a counted `contradicts` link (either direction). */
export function contradictingRules(db: Db, ruleId: string, view: GraphView): Map<string, CountedLink> {
  const rules = new Map<string, CountedLink>();
  for (const counted of countedLinks(db, `rule/${ruleId}`, ["contradicts"], view).sort(byStrength)) {
    const end = parseEndpoint(counted.other);
    if (end?.kind !== "rule" || end.scope !== view.scope || rules.has(end.id)) continue;
    rules.set(end.id, counted);
  }
  return rules;
}

/** The entity and all its ancestors. */
export function selfAndAncestors(db: Db, ids: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const id of ids) for (const ancestor of ancestorIds(db, id)) out.add(ancestor);
  return out;
}
