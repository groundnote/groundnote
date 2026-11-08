import { isFreemailDomain, type IdentityConfig } from "../config/memory/identity.js";
import type { EntryKind } from "../contracts/kinds.js";
import type { Db } from "../db/connection.js";
import { detailEntities } from "../domain/kinds/details.js";
import { redactedIds } from "../domain/redacted.js";
import { legalFormOf, normalize } from "../graph/normalize.js";
import { currentResolver } from "./current.js";

/*
 * Merge proposals (docs/memory/entity-merge.md, D381–D383): clusters of live entities of one scope file that
 * strong signals join, computed on each read; nothing here writes. A person decides every merge on the
 * approval page; "not one" is the only thing stored (`entity_merge_dismissal`), and a split counts as one.
 */

export type MergeSignal = "identifier" | "alias" | "name";

export interface ClusterMember {
  id: string;
  name: string;
  type: string;
  status: "active" | "unconfirmed";
  path: string[];
  /** The strongest signal that joins it to another member. */
  signal: MergeSignal;
  /** Entries whose current version names it in `details`, plus its open links. */
  statements: number;
  /** Up to three entry refs that name it. */
  examples: string[];
  /** Live children: `mergeBatch` refuses it as the given-up entity, so the form does not tick it. */
  children: number;
}

export interface MergeCluster {
  /** The preselected target first: one with children (a merge cannot give it up), active before unconfirmed, then most statements, then the oldest. */
  members: ClusterMember[];
  /** More than one: merging needs the person's explicit choice to merge across types (D383). */
  types: string[];
  /** Pairs of members a person said are not one, or whose merge was split; the form ticks nothing then. */
  dismissed: [string, string][];
  /** More than one: a name without a legal form joined two legal persons (`Acme GmbH`, `Acme AG`); nothing is ticked. */
  legalForms: string[];
}

interface EntityRow {
  id: string;
  seq: number;
  type: string;
  name: string;
  aliases: string;
  parent_id: string | null;
  status: "active" | "unconfirmed";
}

const SIGNAL_RANK: Readonly<Record<MergeSignal, number>> = { identifier: 3, alias: 2, name: 1 };
const EXAMPLES = 3;
/** Steps a member looks for a partner in each direction; only dismissed partners are skipped, so this is never reached in use. */
const MAX_SCAN = 64;

const isPerson = (row: EntityRow): boolean => row.type === "person";

/**
 * Root-first names of each entity's path, from one read of the current versions: a query per member would cost a
 * pass over `entity_current` each. A redacted ancestor carries its marker name already.
 */
function pathsOf(db: Db): (id: string) => string[] {
  const rows = db.prepare("SELECT id, name, parent_id FROM entity_current").all() as { id: string; name: string; parent_id: string | null }[];
  const byId = new Map(rows.map((row) => [row.id, row]));
  return (id) => {
    const names: string[] = [];
    const seen = new Set<string>();
    for (let row = byId.get(id); row !== undefined && !seen.has(row.id); row = row.parent_id === null ? undefined : byId.get(row.parent_id)) {
      seen.add(row.id);
      names.unshift(row.name);
    }
    return names;
  };
}

function liveEntities(db: Db): EntityRow[] {
  const redacted = redactedIds(db, "entity");
  const rows = db
    .prepare(
      `SELECT c.id, e.seq, c.type, c.name, c.aliases, c.parent_id, c.status FROM entity_current c JOIN entity e ON e.id = c.id
        WHERE c.status <> 'archived' ORDER BY e.seq`,
    )
    .all() as EntityRow[];
  return rows.filter((row) => !redacted.has(row.id));
}

/** Domains of non-persons, and the domains of non-persons' role addresses (`info@acme.example`); never a freemail domain. */
function domainsOf(db: Db, identity: IdentityConfig): Map<string, Set<string>> {
  const rows = db
    .prepare(
      `SELECT entity_id, kind, value FROM entity_identifier
        WHERE valid_until IS NULL AND value IS NOT NULL AND origin <> 'proposed' AND (kind = 'domain' OR (kind = 'email' AND role_address = 1))`,
    )
    .all() as { entity_id: string; kind: string; value: string }[];
  const out = new Map<string, Set<string>>();
  for (const row of rows) {
    const domain = (row.kind === "domain" ? row.value : (row.value.split("@")[1] ?? "")).toLowerCase();
    if (domain === "" || isFreemailDomain(identity, domain)) continue;
    const set = out.get(domain) ?? new Set<string>();
    set.add(row.entity_id);
    out.set(domain, set);
  }
  return out;
}

/** Sets a person dismissed and pairs of a split merge: no edge inside them. */
function notOne(db: Db): { pairs: Set<string>; key: (a: string, b: string) => string } {
  const key = (a: string, b: string): string => (a < b ? `${a} ${b}` : `${b} ${a}`);
  const pairs = new Set<string>();
  for (const members of db.prepare("SELECT members FROM entity_merge_dismissal").pluck().all() as string[]) {
    const ids = JSON.parse(members) as string[];
    for (const a of ids) for (const b of ids) if (a < b) pairs.add(key(a, b));
  }
  const splits = db.prepare("SELECT m.from_id, m.into_id FROM entity_split s JOIN entity_merge m ON m.id = s.merge_id").all() as { from_id: string; into_id: string }[];
  for (const s of splits) pairs.add(key(s.from_id, s.into_id));
  return { pairs, key };
}

/**
 * Per entity: how many current entries name it in `details` or by an open link, and the first few of them. A ref to a
 * merged entity counts for what it stands for now, as on its knowledge page.
 */
function statementsOf(db: Db): Map<string, Set<string>> {
  // a Set keeps the order of insertion and stays linear however many entries name one entity
  const out = new Map<string, Set<string>>();
  const current = currentResolver(db);
  const add = (ref: string, rule: string): void => {
    const entity = current(ref).slice("entity/".length);
    const set = out.get(entity);
    if (set === undefined) out.set(entity, new Set([rule]));
    else set.add(rule);
  };
  const rows = db
    .prepare("SELECT rule_id, version, kind, details FROM current_version WHERE status IN ('confirmed','proposed') AND details IS NOT NULL ORDER BY rule_id")
    .all() as { rule_id: string; version: number; kind: EntryKind; details: string }[];
  const redacted = redactedIds(db, "rule");
  for (const row of rows) {
    if (redacted.has(row.rule_id)) continue;
    for (const ref of detailEntities(row.kind, JSON.parse(row.details))) add(ref, `rule/${row.rule_id}@${String(row.version)}`);
  }
  const links = db
    .prepare("SELECT from_ref, to_ref FROM link WHERE valid_to IS NULL AND (from_ref GLOB 'rule/*' OR to_ref GLOB 'rule/*') AND (from_ref GLOB 'entity/*' OR to_ref GLOB 'entity/*')")
    .all() as { from_ref: string; to_ref: string }[];
  for (const link of links) {
    const [entity, rule] = link.from_ref.startsWith("entity/") ? [link.from_ref, link.to_ref] : [link.to_ref, link.from_ref];
    if (redacted.has(rule.slice("rule/".length).split("@")[0] ?? "")) continue;
    add(entity, rule);
  }
  return out;
}

/** Union-find with path compression and union by size: near-constant per step, however long a group is. */
class Components {
  private readonly parent = new Map<string, string>();
  private readonly size = new Map<string, number>();
  find(id: string): string {
    let root = id;
    for (let up = this.parent.get(root); up !== undefined && up !== root; up = this.parent.get(root)) root = up;
    for (let at = id; at !== root; ) {
      const up = this.parent.get(at) ?? root;
      this.parent.set(at, root);
      at = up;
    }
    return root;
  }
  join(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    const [big, small] = (this.size.get(ra) ?? 1) >= (this.size.get(rb) ?? 1) ? [ra, rb] : [rb, ra];
    this.parent.set(small, big);
    this.size.set(big, (this.size.get(big) ?? 1) + (this.size.get(small) ?? 1));
  }
}

/** The merge clusters of one scope file, largest first. */
export function mergeCandidates(db: Db, identity: IdentityConfig): MergeCluster[] {
  const entities = liveEntities(db);
  const byId = new Map(entities.map((row) => [row.id, row]));
  const { pairs: dismissed, key } = notOne(db);
  const signal = new Map<string, MergeSignal>();
  const components = new Components();
  const mark = (id: string, kind: MergeSignal): void => {
    const seen = signal.get(id);
    if (seen === undefined || SIGNAL_RANK[kind] > SIGNAL_RANK[seen]) signal.set(id, kind);
  };
  /**
   * Joins each member of a group to the first earlier and the first later member it may be one with: one edge per
   * member and direction, not every pair (security review: a page view must not grow with the square of a group
   * someone filled with one alias). A member skips only the partners a person dismissed, so the scan stays short.
   */
  const joinGroup = (all: readonly EntityRow[], kind: MergeSignal): void => {
    for (const group of [all.filter(isPerson), all.filter((row) => !isPerson(row))]) joinPart(group, kind);
  };
  /** One part of a group, persons or non-persons: any two may be one unless a person dismissed them. */
  const joinPart = (group: readonly EntityRow[], kind: MergeSignal): void => {
    const first = (b: EntityRow, i: number, step: 1 | -1): EntityRow | undefined => {
      for (let j = i + step, n = 0; j >= 0 && j < group.length && n < MAX_SCAN; j += step, n++) {
        const a = group[j];
        if (a !== undefined && !dismissed.has(key(a.id, b.id))) return a;
      }
      return undefined;
    };
    for (const [i, b] of group.entries()) {
      for (const a of [first(b, i, -1), first(b, i, 1)]) {
        if (a === undefined) continue;
        components.join(a.id, b.id);
        mark(a.id, kind);
        mark(b.id, kind);
      }
    }
  };
  const push = (map: Map<string, EntityRow[]>, at: string, row: EntityRow): void => {
    const list = map.get(at);
    if (list === undefined) map.set(at, [row]);
    else list.push(row);
  };

  // name: equal normalised names under the same parent, legal forms not contradicting each other
  const byName = new Map<string, EntityRow[]>();
  for (const row of entities) {
    const name = normalize(row.name);
    if (name !== "") push(byName, `${row.parent_id ?? ""}\u0000${name}`, row);
  }
  for (const group of byName.values()) {
    // one subgroup per legal form; a name without one joins each of them (two legal forms are flagged, D382)
    const byForm = new Map<string, EntityRow[]>();
    for (const row of group) push(byForm, legalFormOf(row.name), row);
    for (const sub of byForm.values()) joinGroup(sub, "name");
    const plain = byForm.get("");
    const formed = [...byForm.entries()].filter(([form]) => form !== "").map(([, sub]) => sub);
    // a plain name agrees with every legal form, and one form with itself
    if (plain !== undefined) for (const sub of formed) joinGroup([...plain, ...sub], "name");
  }

  // alias: an alias of one is the name or an alias of the other, under the same parent
  const byAlias = new Map<string, EntityRow[]>();
  for (const row of entities) {
    const keys = new Set([row.name, ...(JSON.parse(row.aliases) as string[])].map(normalize).filter((k) => k !== ""));
    for (const k of keys) push(byAlias, `${row.parent_id ?? ""}\u0000${k}`, row);
  }
  // one member per name: members of one name under one parent are already joined by the name signal
  for (const group of byAlias.values()) {
    const byOwnName = new Map<string, EntityRow>();
    for (const row of group) {
      const own = `${isPerson(row) ? "p" : "n"}\u0000${normalize(row.name)}`;
      if (!byOwnName.has(own)) byOwnName.set(own, row);
    }
    if (byOwnName.size > 1) joinGroup([...byOwnName.values()], "alias");
  }

  // identifier: a domain shared by two non-persons, as a domain or as a role address
  for (const ids of domainsOf(db, identity).values()) {
    const rows = [...ids].flatMap((id) => {
      const row = byId.get(id);
      return row === undefined || isPerson(row) ? [] : [row];
    });
    joinGroup(rows, "identifier");
  }

  const statements = statementsOf(db);
  const pathOf = pathsOf(db);
  const children = new Map<string, number>();
  for (const row of entities) if (row.parent_id !== null) children.set(row.parent_id, (children.get(row.parent_id) ?? 0) + 1);
  const groups = new Map<string, EntityRow[]>();
  for (const row of entities) {
    if (!signal.has(row.id)) continue;
    const root = components.find(row.id);
    push(groups, root, row);
  }
  const clusters = [...groups.values()].map((rows): MergeCluster => {
    const seqOf = new Map(rows.map((row) => [row.id, row.seq]));
    const members = rows.map((row): ClusterMember => {
      const refs = [...(statements.get(row.id) ?? [])];
      return {
        id: row.id,
        name: row.name,
        type: row.type,
        status: row.status,
        path: pathOf(row.id),
        signal: signal.get(row.id) ?? "name",
        statements: refs.length,
        examples: refs.slice(0, EXAMPLES),
        children: children.get(row.id) ?? 0,
      };
    });
    const seq = (m: ClusterMember): number => seqOf.get(m.id) ?? 0;
    const rank = (m: ClusterMember): number => (m.children > 0 ? 0 : 2) + (m.status === "active" ? 0 : 1);
    members.sort((a, b) => rank(a) - rank(b) || b.statements - a.statements || seq(a) - seq(b));
    const ids = new Set(members.map((m) => m.id));
    const inside = [...dismissed].map((pair) => pair.split(" ") as [string, string]).filter(([a, b]) => ids.has(a) && ids.has(b));
    return {
      members,
      types: [...new Set(members.map((m) => m.type))].sort(),
      dismissed: inside,
      legalForms: [...new Set(members.map((m) => legalFormOf(m.name)).filter((form) => form !== ""))].sort(),
    };
  });
  return clusters.sort((a, b) => b.members.length - a.members.length || (a.members[0]?.id ?? "").localeCompare(b.members[0]?.id ?? ""));
}
