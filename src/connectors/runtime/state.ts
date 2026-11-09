import type { Db } from "../../db/connection.js";

/**
 * The service runtime's own state in `ops` (ops migration 0017). Only the runtime and the feeders of
 * package `sources` call this; a connector under `src/connectors/<system>/` never sees a database.
 */

export type Owner = `feeder:${string}` | `connector:${string}`;

export function cursorOf(ops: Db, owner: Owner, stream: string): string | null {
  const row = ops.prepare("SELECT value FROM memory_cursor WHERE owner = ? AND stream = ?").get(owner, stream) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setCursorOf(ops: Db, owner: Owner, stream: string, value: string, now: Date): void {
  ops
    .prepare("INSERT INTO memory_cursor (owner, stream, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (owner, stream) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .run(owner, stream, value, now.toISOString());
}

export function dropCursor(ops: Db, owner: Owner, stream: string): void {
  ops.prepare("DELETE FROM memory_cursor WHERE owner = ? AND stream = ?").run(owner, stream);
}

export interface Item {
  external_id: string;
  scope: string;
  source_id: string;
  state: "present" | "gone";
  content_sha?: string | null;
  /** When the foreign system last edited the item as it was read, where it says so. */
  edited_at?: string | null;
  /** When the item was last read or looked at; set by `saveItem`. */
  seen_at?: string;
}

export function itemOf(ops: Db, owner: Owner, externalId: string): Item | undefined {
  return ops.prepare("SELECT external_id, scope, source_id, state, content_sha, edited_at, seen_at FROM memory_item WHERE owner = ? AND external_id = ?").get(owner, externalId) as Item | undefined;
}

/** The item `owner` stored as source `sourceId` of `scope` (index `memory_item_source`). */
export function itemBySource(ops: Db, owner: Owner, scope: string, sourceId: string): Item | undefined {
  return ops
    .prepare("SELECT external_id, scope, source_id, state, content_sha, edited_at, seen_at FROM memory_item WHERE owner = ? AND scope = ? AND source_id = ? ORDER BY external_id LIMIT 1")
    .get(owner, scope, sourceId) as Item | undefined;
}

/** The items of `owner` whose external id starts with `prefix`, for a sweep over one folder or root. */
export function itemsWithPrefix(ops: Db, owner: Owner, prefix: string): Item[] {
  return ops
    .prepare("SELECT external_id, scope, source_id, state FROM memory_item WHERE owner = ? AND substr(external_id, 1, ?) = ? ORDER BY external_id")
    .all(owner, prefix.length, prefix) as Item[];
}

export function saveItem(ops: Db, owner: Owner, item: Item, now: Date): void {
  ops
    .prepare(
      `INSERT INTO memory_item (owner, external_id, scope, source_id, state, content_sha, edited_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (owner, external_id) DO UPDATE SET scope = excluded.scope, source_id = excluded.source_id, state = excluded.state,
         content_sha = coalesce(excluded.content_sha, memory_item.content_sha),
         edited_at = CASE WHEN excluded.state = 'gone' THEN NULL ELSE coalesce(excluded.edited_at, memory_item.edited_at) END,
         seen_at = excluded.seen_at`,
    )
    .run(owner, item.external_id, item.scope, item.source_id, item.state, item.content_sha ?? null, item.edited_at ?? null, now.toISOString());
}

export function addPending(ops: Db, owner: Owner, refs: readonly string[], now: Date): void {
  const insert = ops.prepare("INSERT OR IGNORE INTO memory_pending (owner, ref, requested_at) VALUES (?, ?, ?)");
  ops.transaction(() => {
    for (const ref of refs) insert.run(owner, ref, now.toISOString());
  })();
}

export function pendingOf(ops: Db, owner: Owner, limit: number): string[] {
  return (ops.prepare("SELECT ref FROM memory_pending WHERE owner = ? ORDER BY requested_at, ref LIMIT ?").all(owner, limit) as { ref: string }[]).map((row) => row.ref);
}

export function clearPending(ops: Db, owner: Owner, ref: string): void {
  ops.prepare("DELETE FROM memory_pending WHERE owner = ? AND ref = ?").run(owner, ref);
}

export function countItems(ops: Db, owner: Owner): { present: number; gone: number } {
  const rows = ops.prepare("SELECT state, count(*) AS n FROM memory_item WHERE owner = ? GROUP BY state").all(owner) as { state: "present" | "gone"; n: number }[];
  return { present: rows.find((r) => r.state === "present")?.n ?? 0, gone: rows.find((r) => r.state === "gone")?.n ?? 0 };
}
