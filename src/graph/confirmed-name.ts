import type { Db } from "../db/connection.js";

export interface ConfirmedName {
  version: number;
  name: string;
  aliases: string[];
  decidedBy: string;
  decidedAt: string;
}

/**
 * An entity's confirmed name (architecture.md §16.4, B8): name and aliases of its highest version that a `review`
 * `confirm` with `via = 'single'` targets, never ordered by `decided_at`. Only versions from the entity's newest
 * revival by a split on count (`entity_split.revived_version`), so a revived entity inherits none. Adopted, pending,
 * `revert` and `archive` versions carry no such review, and `bulk`, `move`, `copy` and null never count.
 */
export function confirmedName(db: Db, entityId: string): ConfirmedName | null {
  const row = db
    .prepare(
      `SELECT v.version, v.name, v.aliases, r.decided_by, r.decided_at
         FROM entity_version v JOIN review r ON r.target = 'entity/' || v.id || '@' || v.version
        WHERE v.id = ? AND r.verdict = 'confirm' AND r.via = 'single'
          AND v.version >= coalesce((SELECT max(s.revived_version) FROM entity_split s JOIN entity_merge m ON m.id = s.merge_id
                                       WHERE m.from_id = v.id), 0)
        ORDER BY v.version DESC LIMIT 1`,
    )
    .get(entityId) as { version: number; name: string; aliases: string; decided_by: string; decided_at: string } | undefined;
  if (row === undefined) return null;
  return { version: row.version, name: row.name, aliases: JSON.parse(row.aliases) as string[], decidedBy: row.decided_by, decidedAt: row.decided_at };
}

/** The current name or aliases differ from the confirmed ones; an entity without a confirmed name never differs. */
export function differsFromConfirmed(db: Db, entity: { id: string; name: string; aliases: string }): boolean {
  const confirmed = confirmedName(db, entity.id);
  if (confirmed === null) return false;
  return confirmed.name !== entity.name || JSON.stringify(confirmed.aliases) !== JSON.stringify(JSON.parse(entity.aliases));
}
