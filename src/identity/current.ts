import { MergeRecord } from "../contracts/identity.js";
import type { Db } from "../db/connection.js";
import { mergesOf } from "../graph/merge.js";

/** Never more steps than this: a chain of merges is short, and a loop must end (docs/memory.md §4). */
const MAX_HOPS = 20;

interface MergeRow {
  id: string;
  from_id: string;
  into_id: string;
  decided_by: string;
  decided_at: string;
  reason: string;
  moved: string;
}

/** The merge of `id` no split reversed, if there is one. */
export function openMergeOf(db: Db, id: string): MergeRow | undefined {
  return db
    .prepare(
      `SELECT m.id, m.from_id, m.into_id, m.decided_by, m.decided_at, m.reason, m.moved FROM entity_merge m
        WHERE m.from_id = ? AND NOT EXISTS (SELECT 1 FROM entity_split s WHERE s.merge_id = m.id) ORDER BY m.seq DESC LIMIT 1`,
    )
    .get(id) as MergeRow | undefined;
}

export function toMergeRecord(row: MergeRow): MergeRecord {
  const moved = JSON.parse(row.moved) as { identifiers: string[]; links: string[] };
  return MergeRecord.parse({
    from: `entity/${row.from_id}`,
    into: `entity/${row.into_id}`,
    by: row.decided_by,
    at: row.decided_at,
    reason: row.reason,
    moved: { identifiers: moved.identifiers, links: moved.links },
  });
}

/**
 * What a possibly merged entity stands for now: open merges first, then the `same_as` links a person
 * confirmed before this phase (architecture §15.4a). `merge` is the record of the last merge step.
 */
export function currentEntity(db: Db, id: string): { id: string; merge: MergeRecord | null } {
  return follow(db, id, mergesOf(db));
}

function follow(db: Db, id: string, legacy: ReadonlyMap<string, string>): { id: string; merge: MergeRecord | null } {
  const seen = new Set([id]);
  let current = id;
  let merge: MergeRecord | null = null;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const row = openMergeOf(db, current);
    const next = row?.into_id ?? legacy.get(current);
    if (next === undefined || seen.has(next)) break;
    if (row !== undefined) merge = toMergeRecord(row);
    seen.add(next);
    current = next;
  }
  return { id: current, merge };
}

/**
 * `entity/<id>` → the ref of what it stands for now, for many refs in one read: the legacy `same_as` map is
 * loaded once and each answer remembered. Stored refs stay as written (append-only); a split ends the
 * mapping by itself, because `openMergeOf` counts only merges no split reversed.
 */
export function currentResolver(db: Db): (ref: string) => string {
  const legacy = mergesOf(db);
  const known = new Map<string, string>();
  return (ref) => {
    if (!ref.startsWith("entity/")) return ref;
    let current = known.get(ref);
    if (current === undefined) {
      current = `entity/${follow(db, ref.slice("entity/".length), legacy).id}`;
      known.set(ref, current);
    }
    return current;
  };
}
