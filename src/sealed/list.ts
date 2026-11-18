import { z } from "zod";
import { EntityRef } from "../contracts/kinds.js";
import type { Db } from "../db/connection.js";
import { mergedInto } from "../graph/merge.js";
import { lastConfirmedVersion } from "./events.js";
import { SealedMeta, sealedMeta } from "./meta.js";
import { EXTERNAL_KEY, EXTERNAL_SYSTEM } from "./statements.js";
import { currentSubject } from "./subjects.js";

/**
 * The list of `GET /v1/sealed` (architecture.md §16.15 5b), beside `sealedMeta` rather than in `meta.ts`: it follows the
 * graph's merges, which the CLI, importing `meta.ts` for its schemas, never reaches (AT6).
 */

/** Items of one page. */
export const SEALED_PAGE = 50;

/** `entity/<id>`, `<system>:<key>` as a subject row stores it, or `unresolved` (16.4). */
export const SubjectFilter = z.union([z.literal("unresolved"), EntityRef, z.string().regex(new RegExp(`^${EXTERNAL_SYSTEM}:${EXTERNAL_KEY}$`))]);

export interface SealedListQuery {
  subject?: string | undefined;
  kind?: string | undefined;
  /** A sid; the page starts after it. */
  after?: string | undefined;
}

export const SealedList = z
  .object({
    contract: z.literal("groundnote-sealed/1"),
    items: z.array(SealedMeta).max(SEALED_PAGE),
    merged_from: z.array(z.string()),
    next: z.string().nullable(),
  })
  .strict();
export type SealedList = z.infer<typeof SealedList>;

/** The subject of a row in the form of the filter. */
function subjectKey(row: { type: string; ref: string | null }): string {
  return row.ref ?? "unresolved";
}

/**
 * One page of the scope's entries: per entry `SealedMeta` of its last confirmed version, of its newest where none is
 * confirmed, ordered by sid. `subject` matches the current subject row of the version shown; for `entity/<id>` the entries
 * of every entity `mergedInto` that one (the merges `entity_resolve` follows, a split one no longer) are listed too, under
 * their own subject, and `merged_from` names those entity ids, never a name. `next` is the sid to pass as `after`, null on
 * the last page. Candidates come through `sealed_version_subject_ref`; the exact match is on the version shown.
 */
export function listSealed(db: Db, scope: string, query: SealedListQuery): SealedList {
  const entity = query.subject?.startsWith("entity/") === true ? query.subject.slice("entity/".length) : undefined;
  const mergedFrom = entity === undefined ? [] : mergedInto(db, entity).sort();
  const subjects = query.subject === undefined ? null : [query.subject, ...mergedFrom.map((id) => `entity/${id}`)];
  const bySubject = subjects === null ? "" : query.subject === "unresolved"
    ? "AND EXISTS (SELECT 1 FROM sealed_version_subject s WHERE s.entry_id = e.id AND s.subject_type = 'unresolved')"
    : "AND EXISTS (SELECT 1 FROM sealed_version_subject s WHERE s.subject_ref IN (SELECT value FROM json_each(@subjects)) AND s.entry_id = e.id)";
  const candidates = db
    .prepare(`SELECT e.id FROM sealed_entry e WHERE e.seq > @after AND (@kind IS NULL OR e.kind = @kind) ${bySubject} ORDER BY e.seq`)
    .all({ after: query.after === undefined ? 0 : Number(query.after.slice(1)), kind: query.kind ?? null, ...(subjects === null ? {} : { subjects: JSON.stringify(subjects) }) }) as { id: string }[];
  const items: SealedMeta[] = [];
  let next: string | null = null;
  let lastSid: string | null = null;
  for (const { id } of candidates) {
    const n = lastConfirmedVersion(db, id) ?? (db.prepare("SELECT max(n) AS n FROM sealed_version WHERE entry_id = ?").get(id) as { n: number | null }).n;
    // An entry without a version, or a version without a subject row, is damage, never an entry to leave out.
    if (n === null) throw new Error("sealed: a stored entry has no version");
    const shown = currentSubject(db, id, n);
    if (shown === undefined) throw new Error("sealed: a stored version has no subject row");
    if (subjects !== null && !subjects.includes(subjectKey(shown))) continue;
    // A 51st match only tells that a next page exists: the page ends at the 50th, whose sid is `next`.
    if (items.length === SEALED_PAGE) {
      next = lastSid;
      break;
    }
    const meta = sealedMeta(db, scope, id, n);
    if (meta === undefined) throw new Error("sealed: a stored version has no meta");
    items.push(meta);
    lastSid = id.slice(scope.length + 1);
  }
  return { contract: "groundnote-sealed/1", items, merged_from: mergedFrom, next };
}
