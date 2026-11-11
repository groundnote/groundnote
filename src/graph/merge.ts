import type { Db } from "../db/connection.js";

const ENTITY_LINK = /^entity\/(.+)$/;
const MAX_HOPS = 20;

/**
 * Both ends of every entity `same_as` a person confirmed (architecture §15.4a, D137), then every merge of
 * docs/memory.md §4 that no split reversed.
 */
function confirmedPairs(db: Db): [string, string][] {
  const rows = db
    .prepare(
      `SELECT l.from_ref, l.to_ref FROM link l
        WHERE EXISTS (SELECT 1 FROM review r WHERE r.target = 'link/' || l.id AND r.verdict = 'confirm') AND l.type = 'same_as' AND l.valid_to IS NULL AND l.from_ref LIKE 'entity/%' AND l.to_ref LIKE 'entity/%'`,
    )
    .all() as { from_ref: string; to_ref: string }[];
  const linked = rows.flatMap((row) => {
    const from = ENTITY_LINK.exec(row.from_ref)?.[1];
    const to = ENTITY_LINK.exec(row.to_ref)?.[1];
    return from === undefined || to === undefined ? [] : [[from, to] as [string, string]];
  });
  const recorded = db
    .prepare("SELECT m.from_id, m.into_id FROM entity_merge m WHERE NOT EXISTS (SELECT 1 FROM entity_split s WHERE s.merge_id = m.id) ORDER BY m.seq")
    .all() as { from_id: string; into_id: string }[];
  return [...linked, ...recorded.map((row) => [row.from_id, row.into_id] as [string, string])];
}

/** `to_ref` of every confirmed `same_as` and open merge; later pairs win, so a recorded merge wins over a `same_as`. */
function confirmedMerges(db: Db): Map<string, string> {
  return new Map(confirmedPairs(db));
}

/** The entity that stands for `id` after confirmed merges; `id` itself if there is none. A loop stops where it closes. */
export function survivorOf(merges: ReadonlyMap<string, string>, id: string): string {
  const seen = new Set<string>([id]);
  let current = id;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const next = merges.get(current);
    if (next === undefined || seen.has(next)) return current;
    seen.add(next);
    current = next;
  }
  return current;
}

export function mergesOf(db: Db): ReadonlyMap<string, string> {
  return confirmedMerges(db);
}

/**
 * Every entity joined to `id` by confirmed `same_as`, in either direction and through any number of others, without
 * `id` itself: the group of duplicates a redaction must offer (docs/redaction.md §2, D233). Unlike `survivorOf` it
 * follows no direction, so neither a loop, a second merge from one entity nor a long chain hides a member.
 */
export function mergeGroupOf(db: Db, id: string): string[] {
  const neighbours = new Map<string, string[]>();
  for (const [from, to] of confirmedPairs(db)) {
    for (const [end, other] of [[from, to], [to, from]] as const) {
      const known = neighbours.get(end);
      if (known === undefined) neighbours.set(end, [other]);
      else known.push(other);
    }
  }
  const seen = new Set<string>([id]);
  const queue = [id];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const other of neighbours.get(next) ?? []) {
      if (seen.has(other)) continue;
      seen.add(other);
      queue.push(other);
    }
  }
  seen.delete(id);
  return [...seen].sort();
}

/** The entities merged into `id`, directly or through another. */
export function mergedInto(db: Db, id: string): string[] {
  const merges = confirmedMerges(db);
  return [...merges.keys()].filter((from) => from !== id && survivorOf(merges, from) === id);
}
