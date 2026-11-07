import { redactedIds, redactedRead } from "../domain/redacted.js";
import type { RedactedAs } from "../domain/schemas.js";
import type { GraphDeps } from "./deps.js";
import { GraphError, REMEDY, type Next } from "./errors.js";
import { entityRef } from "./ids.js";
import { pathOf, requireEntity, toEntityOut, type EntityOut, type EntityStatus, type Guidance } from "./read.js";

/** Contract constants (§6, §7). */
export const TREE_MAX_DEPTH = 3;
export const TREE_PAGE = 50;
export const TREE_MAX_NODES = 200;

export interface TreeNode {
  id: string;
  name: string;
  type: string;
  status: EntityStatus;
  parent_id: string | null;
  depth: number;
  children: number;
  hidden_children: number;
}

/** A redacted node keeps its place and its children, not its name (docs/redaction.md 5.6). */
export type RedactedTreeNode = RedactedAs<"name" | "type" | "status"> & Pick<TreeNode, "id" | "parent_id" | "depth" | "children" | "hidden_children">;

export interface TreeResult extends Guidance {
  root: EntityOut | RedactedAs<Exclude<keyof EntityOut, "ref">> | null;
  levels: { depth: number; total: number; shown: number }[];
  nodes: (TreeNode | RedactedTreeNode)[];
  page: number;
  pages: number;
}

export interface TreeInput {
  /** Without an id the top level of the deps' scope (D61). */
  id?: string | undefined;
  depth?: number | undefined;
  page?: number | undefined;
}

type ChildRow = Omit<TreeNode, "depth" | "hidden_children">;

const CHILDREN_COLUMNS = `k.id, k.name, k.type, k.status, k.parent_id,
  (SELECT count(*) FROM entity_closure g JOIN entity_current h ON h.id = g.descendant_id
    WHERE g.ancestor_id = k.id AND g.depth = 1 AND h.status <> 'archived') AS children`;

/** `entity_tree`: a page of direct children, then up to 50 children per node while fewer than 200 nodes. */
export function entityTree(deps: GraphDeps, input: TreeInput): TreeResult {
  const depth = input.depth ?? 1;
  const page = input.page ?? 1;
  if (depth > TREE_MAX_DEPTH) {
    throw new GraphError({
      error: "depth-limit",
      remedy: REMEDY.treeDepth,
      next: [{ tool: "entity_tree", why: "ask again with depth 3 or less" }],
      limit: TREE_MAX_DEPTH,
    });
  }
  const db = deps.db;
  const rootRow = input.id === undefined ? undefined : requireEntity(deps, input.id);
  const rootId = rootRow?.id ?? null;

  const childrenOf = db.prepare(
    `SELECT ${CHILDREN_COLUMNS} FROM entity_closure c JOIN entity_current k ON k.id = c.descendant_id
      WHERE c.ancestor_id = ? AND c.depth = 1 AND k.status <> 'archived'
      ORDER BY lower(k.name), k.id LIMIT ? OFFSET ?`,
  );
  const topLevel = db.prepare(
    `SELECT ${CHILDREN_COLUMNS} FROM entity_current k
      WHERE k.parent_id IS NULL AND k.status <> 'archived' ORDER BY lower(k.name), k.id LIMIT ? OFFSET ?`,
  );
  const firstLevel = (
    rootId === null
      ? topLevel.all(TREE_PAGE, (page - 1) * TREE_PAGE)
      : childrenOf.all(rootId, TREE_PAGE, (page - 1) * TREE_PAGE)
  ) as ChildRow[];

  const nodes: TreeNode[] = firstLevel.map((row) => ({ ...row, depth: 1, hidden_children: row.children }));
  let previous = nodes.slice();
  for (let level = 2; level <= depth && nodes.length < TREE_MAX_NODES; level++) {
    const current: TreeNode[] = [];
    for (const parent of previous) {
      if (nodes.length >= TREE_MAX_NODES) break;
      const room = Math.min(TREE_PAGE, TREE_MAX_NODES - nodes.length);
      const rows = childrenOf.all(parent.id, room, 0) as ChildRow[];
      for (const row of rows) {
        const node: TreeNode = { ...row, depth: level, hidden_children: row.children };
        nodes.push(node);
        current.push(node);
      }
      parent.hidden_children = parent.children - rows.length;
    }
    previous = current;
  }

  const levels = levelCounts(deps, rootId, depth).map((l) => ({
    ...l,
    shown: nodes.filter((n) => n.depth === l.depth).length,
  }));
  const total = levels.find((l) => l.depth === 1)?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / TREE_PAGE));
  const next: Next[] = [];
  const cut = nodes.find((n) => n.hidden_children > 0);
  if (cut !== undefined) next.push({ tool: "entity_tree", why: `expand ${cut.id} (${String(cut.hidden_children)} hidden)` });
  if (page < pages) next.push({ tool: "entity_tree", why: `next page ${String(page + 1)} of ${String(pages)}` });
  const redacted = redactedIds(db, "entity");
  return {
    path: rootId === null ? [] : pathOf(db, rootId),
    next,
    root: rootRow === undefined ? null : (redactedRead(db, entityRef(rootRow.id)) ?? toEntityOut(deps, rootRow)),
    levels,
    nodes: nodes.map((node) => {
      const shape = redacted.has(node.id) ? redactedRead(db, entityRef(node.id)) : undefined;
      if (shape === undefined) return node;
      return { ...shape, id: node.id, parent_id: node.parent_id, depth: node.depth, children: node.children, hidden_children: node.hidden_children };
    }),
    page,
    pages,
  };
}

function levelCounts(deps: GraphDeps, rootId: string | null, depth: number): { depth: number; total: number }[] {
  const rows =
    rootId === null
      ? deps.db
          .prepare(
            `SELECT n AS depth, count(*) AS total FROM (
               SELECT c.descendant_id AS id, max(c.depth) + 1 AS n FROM entity_closure c GROUP BY c.descendant_id) l
             JOIN entity_current k ON k.id = l.id
             WHERE k.status <> 'archived' AND l.n <= ? GROUP BY l.n ORDER BY l.n`,
          )
          .all(depth)
      : deps.db
          .prepare(
            `SELECT c.depth AS depth, count(*) AS total FROM entity_closure c
               JOIN entity_current k ON k.id = c.descendant_id
              WHERE c.ancestor_id = ? AND c.depth BETWEEN 1 AND ? AND k.status <> 'archived'
              GROUP BY c.depth ORDER BY c.depth`,
          )
          .all(rootId, depth);
  return rows as { depth: number; total: number }[];
}
