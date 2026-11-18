import type { Db } from "../db/connection.js";
import { confirmedName, differsFromConfirmed } from "../graph/confirmed-name.js";
import { sealedRef } from "./ref.js";

/**
 * Subjects of sealed versions, read only (architecture.md §16.4, §16.13 3b): the current row of a version, whether its
 * label is confirmed, who gave the name, and whether an entity is a sealed subject. `store.ts` writes the rows. The import
 * closure holds no file the structure policy may not import (AT1c), so `classify.ts` reads it.
 */

export interface SubjectRow {
  entryId: string;
  n: number;
  seq: number;
  type: "entity" | "external" | "unresolved";
  ref: string | null;
  label: string | null;
}

const CURRENT = `SELECT s.entry_id, s.n, s.seq, s.subject_type, s.subject_ref, s.subject_label FROM sealed_version_subject s
  WHERE s.seq = (SELECT max(seq) FROM sealed_version_subject m WHERE m.entry_id = s.entry_id AND m.n = s.n)`;

interface Raw {
  entry_id: string;
  n: number;
  seq: number;
  subject_type: SubjectRow["type"];
  subject_ref: string | null;
  subject_label: string | null;
}

const toRow = (raw: Raw): SubjectRow => ({ entryId: raw.entry_id, n: raw.n, seq: raw.seq, type: raw.subject_type, ref: raw.subject_ref, label: raw.subject_label });

/** The current subject row of one version: the one with the highest `seq`. */
export function currentSubject(db: Db, entryId: string, n: number): SubjectRow | undefined {
  const raw = db.prepare(`${CURRENT} AND s.entry_id = ? AND s.n = ?`).get(entryId, n) as Raw | undefined;
  return raw === undefined ? undefined : toRow(raw);
}

/** Every version whose current subject is the entity. */
export function versionsOfEntity(db: Db, entityId: string): SubjectRow[] {
  return (db.prepare(`${CURRENT} AND s.subject_type = 'entity' AND s.subject_ref = ?`).all(`entity/${entityId}`) as Raw[]).map(toRow);
}

/** The entity is the current subject of a sealed version: a rename of it waits under `sealed-subject`. */
export function isSealedSubject(db: Db, entityId: string): boolean {
  return versionsOfEntity(db, entityId).length > 0;
}

/** Derived at every check, never stored: an entity row's label equals the entity's confirmed name now (16.4). */
export function labelConfirmed(db: Db, row: SubjectRow): boolean {
  if (row.type !== "entity" || row.ref === null || row.label === null) return false;
  return confirmedName(db, row.ref.slice("entity/".length))?.name === row.label;
}

/**
 * The entity is listed under `sealed-subject` (architecture.md §16.4, §16.13 3c), computed on read: it is the current
 * subject of a sealed version, and it has no confirmed name, or its current name or aliases differ from the confirmed
 * ones, or a current label differs from the confirmed name.
 */
export function listedUnderSealedSubject(db: Db, entity: { id: string; name: string; aliases: string }): boolean {
  const rows = versionsOfEntity(db, entity.id);
  if (rows.length === 0) return false;
  const confirmed = confirmedName(db, entity.id);
  if (confirmed === null || differsFromConfirmed(db, entity)) return true;
  return rows.some((row) => row.label !== confirmed.name);
}

/**
 * Bulk and move refuse the entity with `name-unconfirmed` (§16.4): it has a confirmed name its current name or aliases
 * differ from, or it is listed under `sealed-subject`. Only in a scope under `sealed.scopes` (C1); the caller checks that.
 */
export function nameUnconfirmed(db: Db, entity: { id: string; name: string; aliases: string }): boolean {
  return differsFromConfirmed(db, entity) || listedUnderSealedSubject(db, entity);
}

/** The entities that are the current subject of a sealed version, in the order of their first entry. */
export function subjectEntities(db: Db): string[] {
  const rows = db
    .prepare(`SELECT s.subject_ref FROM (${CURRENT}) s JOIN sealed_entry e ON e.id = s.entry_id
        WHERE s.subject_type = 'entity' GROUP BY s.subject_ref ORDER BY min(e.seq)`)
    .all() as { subject_ref: string }[];
  return rows.map((row) => row.subject_ref.slice("entity/".length));
}

/** The sealed versions whose current subject is the entity, by kind and ref (§16.10), never a value. */
export function sealedEntriesOf(db: Db, scope: string, entityId: string): { kind: string; ref: string }[] {
  const rows = db
    .prepare(`SELECT e.kind, s.entry_id, s.n FROM (${CURRENT}) s JOIN sealed_entry e ON e.id = s.entry_id
        WHERE s.subject_type = 'entity' AND s.subject_ref = ? ORDER BY e.seq, s.n`)
    .all(`entity/${entityId}`) as { kind: string; entry_id: string; n: number }[];
  return rows.map((row) => ({ kind: row.kind, ref: sealedRef(scope, row.entry_id.slice(scope.length + 1), row.n) }));
}

/** The row of a version sealed into its envelope (`seq` 1): its label is what `sealed_label` compares against (16.8). */
export function sealedSubject(db: Db, entryId: string, n: number): SubjectRow | undefined {
  const raw = db.prepare("SELECT entry_id, n, seq, subject_type, subject_ref, subject_label FROM sealed_version_subject WHERE entry_id = ? AND n = ? AND seq = 1").get(entryId, n) as Raw | undefined;
  return raw === undefined ? undefined : toRow(raw);
}

/**
 * The version that gave the entity `name`: among the versions that can set a name, the earliest of the newest run carrying
 * it. Without `name` the current name; a name no such version carries has no giver. The approval channel writes only
 * `confirm`, `revert` and `archive` (0002, graph.md §3.2), which take a name over or bring one back and never give one of
 * their own (D418), so they are skipped and the giver is that of the version whose value they carry: always an agent
 * version (`mcp`, `api`). An update that keeps the name stays inside the run and gives nothing either.
 */
function nameGiver(db: Db, entityId: string, name?: string): { changed_by: string; changed_at: string } | undefined {
  const all = db.prepare("SELECT name, change, changed_by, changed_at FROM entity_version WHERE id = ? ORDER BY version DESC").all(entityId) as {
    name: string;
    change: string;
    changed_by: string;
    changed_at: string;
  }[];
  const target = name ?? all[0]?.name;
  const versions = all.filter((version) => !["confirm", "revert", "archive"].includes(version.change));
  const start = versions.findIndex((version) => version.name === target);
  if (start === -1) return undefined;
  const end = versions.findIndex((version, index) => index > start && version.name !== target);
  return versions[(end === -1 ? versions.length : end) - 1];
}

/** Who gave the entity its current name and when: `changed_by` and `changed_at` of its giver (`nameGiver`), never a person's confirm, revert or archive. */
export function nameGivenBy(db: Db, entityId: string): { changedBy: string; changedAt: string } | undefined {
  const giver = nameGiver(db, entityId);
  return giver === undefined ? undefined : { changedBy: giver.changed_by, changedAt: giver.changed_at };
}

/**
 * `named` of an operation's ref (16.8, D418): who gave the signed label and when, from the version that gave exactly that
 * label, not the entity's current name. A person's confirm, revert or archive is never the giver (`nameGiver`), so a label
 * a person took over or brought back stays named for the agent that gave it; only a label no version carries has none.
 */
export function labelNamed(db: Db, entityId: string, label: string): { by: string; at: string } | undefined {
  const giver = nameGiver(db, entityId, label);
  return giver === undefined ? undefined : { by: giver.changed_by, at: giver.changed_at };
}

/**
 * The other ends of `same_as` links of the entity that a person confirmed (16.4, condition of the 3a security review): a
 * match that follows a merge goes only through these. A review with `via = 'copy'` was copied by a merge or a split and
 * confirms nothing; one with `via` null comes from before PR 3, its path is unknown, and it counts neither (fail-closed).
 * An ended link counts neither. No production caller yet: groundwork for the resolution of PR 9 and 10.
 */
export function confirmedSameAs(db: Db, entityId: string): string[] {
  const rows = db
    .prepare(
      `SELECT CASE WHEN l.from_ref = @ref THEN l.to_ref ELSE l.from_ref END AS other FROM link l
         JOIN review r ON r.target = 'link/' || l.id
        WHERE l.type = 'same_as' AND l.valid_to IS NULL AND (l.from_ref = @ref OR l.to_ref = @ref)
          AND r.verdict = 'confirm' AND r.via IS NOT NULL AND r.via <> 'copy'
        ORDER BY l.seq`,
    )
    .all({ ref: `entity/${entityId}` }) as { other: string }[];
  return rows.map((row) => row.other);
}

/**
 * P12: the entity is archived, by a person or by a merge, which archives the given-up entity (16.4), or has no current
 * row; shared by the draft of an operation and the release order (16.17 4g-2).
 */
export function entityArchived(db: Db, entityId: string): boolean {
  const row = db.prepare("SELECT status FROM entity_current WHERE id = ?").get(entityId) as { status: string } | undefined;
  return row === undefined || row.status === "archived";
}
