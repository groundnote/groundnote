import type { Db } from "../db/connection.js";
import { sealedRef } from "./ref.js";
import type { Subject } from "./statements.js";
import { currentSubject } from "./subjects.js";

/**
 * `SealedMeta` of one version (architecture.md §16.10): never a value, content, file name, exact size or release
 * history. Until PR 4 writes events every version is `pending` and nothing is `confirmed` or `current` (16.13 3b).
 */
export interface SealedMeta {
  contract: "groundnote-sealed/1";
  ref: string;
  kind: string;
  form: "value" | "document";
  subject: Subject;
  status: "pending" | "active" | "locked" | "deleted";
  origin: "person" | "agent" | "service" | "client" | "intake" | "dms";
  confirmed: { at: string; by: "signer" | "policy" } | null;
  version: number;
  current: boolean;
  versions: number;
  tier: "standard" | "strict";
  verified: "none" | "structural" | "full";
  valid_until: string | null;
  document_date: string | null;
  document: { media_type: string; size_bucket: number } | null;
  created_at: string;
  changed_at: string;
}

interface Row {
  kind: string;
  form: SealedMeta["form"];
  origin: string;
  valid_until: string | null;
  document_date: string | null;
  media_type: string | null;
  size_bucket: number;
  created_at: string;
  tier: SealedMeta["tier"];
  versions: number;
}

function originOf(origin: string): SealedMeta["origin"] {
  if (origin.startsWith("intake:")) return "intake";
  if (origin.startsWith("dms:")) return "dms";
  return origin as SealedMeta["origin"];
}

export function subjectOf(type: string, ref: string | null): Subject {
  if (type === "entity" && ref !== null) return { type: "entity", ref };
  if (type === "external" && ref !== null) {
    const colon = ref.indexOf(":");
    return { type: "external", system: ref.slice(0, colon), key: ref.slice(colon + 1) };
  }
  return { type: "unresolved" };
}

/** `full` with a `full` check that holds, `structural` with a structural one, else `none` (16.6). */
function verifiedOf(db: Db, entryId: string, n: number): SealedMeta["verified"] {
  const kinds = (
    db
      .prepare(
        `SELECT DISTINCT c.verify_kind FROM sealed_blob_check c JOIN sealed_blob b USING (entry_id, n, gen)
          WHERE c.entry_id = ? AND c.n = ? AND c.ok = 1 AND c.blob_sha256 = b.blob_sha256
            AND b.gen = (SELECT max(gen) FROM sealed_blob WHERE entry_id = c.entry_id AND n = c.n)`,
      )
      .all(entryId, n) as { verify_kind: string }[]
  ).map((row) => row.verify_kind);
  if (kinds.includes("full")) return "full";
  return kinds.includes("structural") ? "structural" : "none";
}

export function sealedMeta(db: Db, scope: string, entryId: string, n: number): SealedMeta | undefined {
  const row = db
    .prepare(
      `SELECT e.kind, e.form, e.origin, v.valid_until, v.document_date, v.media_type, v.size_bucket, v.created_at, b.tier,
              (SELECT count(*) FROM sealed_version WHERE entry_id = e.id) AS versions
         FROM sealed_entry e JOIN sealed_version v ON v.entry_id = e.id
         JOIN sealed_blob b ON b.entry_id = v.entry_id AND b.n = v.n
        WHERE e.id = ? AND v.n = ? ORDER BY b.gen DESC LIMIT 1`,
    )
    .get(entryId, n) as Row | undefined;
  const subject = currentSubject(db, entryId, n);
  if (row === undefined || subject === undefined) return undefined;
  const changed = (db.prepare("SELECT max(at) AS at FROM sealed_version_subject WHERE entry_id = ? AND n = ?").get(entryId, n) as { at: string }).at;
  const sid = entryId.slice(scope.length + 1);
  return {
    contract: "groundnote-sealed/1",
    ref: sealedRef(scope, sid, n),
    kind: row.kind,
    form: row.form,
    subject: subjectOf(subject.type, subject.ref),
    status: "pending",
    origin: originOf(row.origin),
    confirmed: null,
    version: n,
    current: false,
    versions: row.versions,
    tier: row.tier,
    verified: verifiedOf(db, entryId, n),
    valid_until: row.valid_until,
    document_date: row.document_date,
    document: row.media_type === null ? null : { media_type: row.media_type, size_bucket: row.size_bucket },
    created_at: row.created_at,
    changed_at: changed > row.created_at ? changed : row.created_at,
  };
}
