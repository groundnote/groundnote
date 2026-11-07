import type { Db } from "../db/connection.js";

/** Only writer of `entity_closure` (K3, AT5); called after the version insert, in its transaction. */
export function addToClosure(db: Db, id: string, parentId: string | null): void {
  db.prepare("INSERT INTO entity_closure (ancestor_id, descendant_id, depth) VALUES (?, ?, 0)").run(id, id);
  if (parentId === null) return;
  db.prepare(
    `INSERT INTO entity_closure (ancestor_id, descendant_id, depth)
     SELECT ancestor_id, ?, depth + 1 FROM entity_closure WHERE descendant_id = ?`,
  ).run(id, parentId);
}

/** Re-attaches the subtree of `id` below `newParentId` (null: top level). */
export function moveInClosure(db: Db, id: string, newParentId: string | null): void {
  db.prepare(
    `DELETE FROM entity_closure
      WHERE descendant_id IN (SELECT descendant_id FROM entity_closure WHERE ancestor_id = @x)
        AND ancestor_id NOT IN (SELECT descendant_id FROM entity_closure WHERE ancestor_id = @x)`,
  ).run({ x: id });
  if (newParentId === null) return;
  db.prepare(
    `INSERT INTO entity_closure (ancestor_id, descendant_id, depth)
     SELECT p.ancestor_id, s.descendant_id, p.depth + s.depth + 1
       FROM entity_closure p JOIN entity_closure s ON s.ancestor_id = @x
      WHERE p.descendant_id = @parent`,
  ).run({ x: id, parent: newParentId });
}

export interface ClosureRow {
  ancestor_id: string;
  descendant_id: string;
  depth: number;
}

/** The closure as it follows from `entity_current.parent_id`, ordered; nothing is written. */
export function expectedClosure(db: Db): ClosureRow[] {
  return db
    .prepare(
      `WITH RECURSIVE up(ancestor_id, descendant_id, depth) AS (
         SELECT id, id, 0 FROM entity_current
         UNION ALL
         SELECT k.parent_id, up.descendant_id, up.depth + 1
           FROM up JOIN entity_current k ON k.id = up.ancestor_id WHERE k.parent_id IS NOT NULL)
       SELECT ancestor_id, descendant_id, depth FROM up ORDER BY ancestor_id, descendant_id`,
    )
    .all() as ClosureRow[];
}

export function storedClosure(db: Db): ClosureRow[] {
  return db
    .prepare("SELECT ancestor_id, descendant_id, depth FROM entity_closure ORDER BY ancestor_id, descendant_id")
    .all() as ClosureRow[];
}

/** Recomputes the whole closure from `entity_current.parent_id` (repair; K3). */
export function rebuildClosure(db: Db): void {
  db.transaction(() => {
    db.prepare("DELETE FROM entity_closure").run();
    const insert = db.prepare("INSERT INTO entity_closure (ancestor_id, descendant_id, depth) VALUES (?, ?, ?)");
    for (const row of expectedClosure(db)) insert.run(row.ancestor_id, row.descendant_id, row.depth);
  })();
}
