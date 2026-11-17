import type { Db } from "../db/connection.js";
import { parseSignedStatement } from "./chain.js";
import type { SealedStatementOf, SshFingerprint } from "./statements.js";
import { currentSubject, labelConfirmed } from "./subjects.js";

/**
 * The signer events of sealed versions, read only (architecture.md §16.6, §16.14 4g, §16.17 4g-1): the status of a
 * version, its signer `SealedConfirm` with the greatest `at`, whether that confirmation still matches the current subject
 * and its confirmed label, and the last confirmed versions of an entry. PR 4 has no writer of `sealed_event` (R8); the
 * rows come from tests until the confirmation flow of PR 5 and 6 stores what a signer signed. A confirmation counts only
 * for the blob it names when that is the version's current blob: a re-sealed blob keeps it only through a holder-signed
 * map (Q13), which 4j brings, so until then it fails closed. A policy confirmation makes a version active, never
 * releasable outside `display`.
 */

export type SealedConfirm = SealedStatementOf<"groundnote-sealed-confirm">;

export interface VersionStatus {
  status: "pending" | "active";
  confirmedBy: "signer" | "policy" | null;
  /** A signed `lock` without a later `unlock` covers the whole entry (16.6, 16.8). */
  locked: boolean;
}

export interface StoredConfirm {
  statement: SealedConfirm;
  /** The signed bytes as stored. */
  text: string;
  signature: string;
  by: SshFingerprint;
  at: string;
}

/** The hash of the version's current blob (the highest generation). */
const CURRENT_BLOB = "(SELECT b.blob_sha256 FROM sealed_blob b WHERE b.entry_id = e.entry_id AND b.n = e.n ORDER BY b.gen DESC LIMIT 1)";
const CONFIRM_OF_CURRENT = `e.kind = 'confirm' AND e.blob_sha256 = ${CURRENT_BLOB}`;
/**
 * Greatest `at` first. `julianday` is exact to the millisecond, and migration 0051 admits no finer `at`, so the order
 * is that of the instants; only two equal instants fall back to the insert order (`seq`).
 */
const NEWEST = "ORDER BY julianday(e.at) DESC, e.seq DESC";

/** A signed `lock` whose `at` is at least that of every `unlock` of the entry: at a tie the lock holds (fail-closed). */
export function entryLocked(db: Db, entryId: string): boolean {
  const row = db
    .prepare(
      `SELECT (SELECT max(julianday(at)) FROM sealed_event WHERE entry_id = @entry AND kind = 'lock') AS locked,
              (SELECT max(julianday(at)) FROM sealed_event WHERE entry_id = @entry AND kind = 'unlock') AS unlocked`,
    )
    .get({ entry: entryId }) as { locked: number | null; unlocked: number | null };
  return row.locked !== null && (row.unlocked === null || row.locked >= row.unlocked);
}

/** `pending` until a `confirm` of the current blob, then `active` by a signer (which wins) or by policy (16.6). */
export function versionStatus(db: Db, entryId: string, n: number): VersionStatus {
  const row = db
    .prepare(
      `SELECT max(e.by <> 'policy') AS signer, count(*) AS confirms FROM sealed_event e
        WHERE e.entry_id = ? AND e.n = ? AND ${CONFIRM_OF_CURRENT}`,
    )
    .get(entryId, n) as { signer: number | null; confirms: number };
  const confirmedBy = row.confirms === 0 ? null : row.signer === 1 ? "signer" : "policy";
  return { status: confirmedBy === null ? "pending" : "active", confirmedBy, locked: entryLocked(db, entryId) };
}

/**
 * When and by what the version's current blob was confirmed, as `SealedMeta.confirmed` shows it (16.6, 16.10): a signer's
 * confirmation wins over a policy one, as in `versionStatus`, and of those the one with the greatest `at`; null while
 * `pending`. Neither the signer nor the statement leaves this function.
 */
export function confirmationOf(db: Db, entryId: string, n: number): { at: string; by: "signer" | "policy" } | null {
  const row = db
    .prepare(`SELECT e.at, e.by <> 'policy' AS signer FROM sealed_event e WHERE e.entry_id = ? AND e.n = ? AND ${CONFIRM_OF_CURRENT} ORDER BY signer DESC, julianday(e.at) DESC, e.seq DESC LIMIT 1`)
    .get(entryId, n) as { at: string; signer: number } | undefined;
  return row === undefined ? null : { at: row.at, by: row.signer === 1 ? "signer" : "policy" };
}

/**
 * The signer `SealedConfirm` of the version with the greatest `at`, whatever blob it names; undefined without one. A
 * stored row that no longer parses is damage, never an answer.
 */
export function signerConfirm(db: Db, entryId: string, n: number): StoredConfirm | undefined {
  const row = db
    .prepare(`SELECT e.statement, e.signature, e.by, e.at FROM sealed_event e WHERE e.entry_id = ? AND e.n = ? AND e.kind = 'confirm' AND e.by <> 'policy' ${NEWEST} LIMIT 1`)
    .get(entryId, n) as { statement: string; signature: string; by: SshFingerprint; at: string } | undefined;
  if (row === undefined) return undefined;
  const parsed = parseSignedStatement("groundnote-sealed-confirm", Buffer.from(row.statement, "utf8"));
  if (!parsed.ok) throw new Error(`sealed: stored confirmation no longer parses (${parsed.code})`);
  return { statement: parsed.statement, text: row.statement, signature: row.signature, by: row.by, at: row.at };
}

/** The ref the host stores for a subject row: `entity/<id>`, `<system>:<key>`, null for `unresolved` (16.4). */
function subjectRefOf(subject: SealedConfirm["subject"]): string | null {
  if (subject.type === "entity") return subject.ref;
  if (subject.type === "external") return `${subject.system}:${subject.key}`;
  return null;
}

/**
 * The confirmation still holds for the version as it stands (16.4, 16.6): it names the current blob and the current
 * subject, and for an entity the current row's label is confirmed and equal to the confirmation's label. So after A, B
 * and A again without a confirmation of B the confirmation of A counts; with one of B, B is the newest and A needs a new
 * one. An `unresolved` current subject never matches.
 */
export function confirmMatches(db: Db, entryId: string, n: number, confirm: SealedConfirm): boolean {
  const current = currentSubject(db, entryId, n);
  const blob = db.prepare("SELECT blob_sha256 FROM sealed_blob WHERE entry_id = ? AND n = ? ORDER BY gen DESC LIMIT 1").get(entryId, n) as { blob_sha256: string } | undefined;
  if (current === undefined || blob?.blob_sha256 !== confirm.blob_sha256) return false;
  if (current.type === "unresolved" || current.type !== confirm.subject.type || current.ref !== subjectRefOf(confirm.subject)) return false;
  if (current.type === "external") return true;
  return labelConfirmed(db, current) && current.label === confirm.subject_label;
}

export type ReleasableCode = "sealed-pending" | "sealed-unconfirmed";

/**
 * Whether the version may go into a sink other than `display` (16.6): `sealed-pending` without any confirmation of its
 * current blob, `sealed-unconfirmed` with only a policy confirmation, or when the signer confirmation with the greatest
 * `at` no longer matches (`confirmMatches`).
 */
export function releasable(db: Db, entryId: string, n: number): { ok: true; confirm: StoredConfirm } | { ok: false; code: ReleasableCode } {
  const status = versionStatus(db, entryId, n);
  if (status.confirmedBy === null) return { ok: false, code: "sealed-pending" };
  const confirm = signerConfirm(db, entryId, n);
  if (confirm === undefined || !confirmMatches(db, entryId, n, confirm.statement)) return { ok: false, code: "sealed-unconfirmed" };
  return { ok: true, confirm };
}

/** The highest version of the entry confirmed for its current blob, by a signer or by policy; null without one. */
export function lastConfirmedVersion(db: Db, entryId: string): number | null {
  return (db.prepare(`SELECT max(e.n) AS n FROM sealed_event e WHERE e.entry_id = ? AND ${CONFIRM_OF_CURRENT}`).get(entryId) as { n: number | null }).n;
}

/** The highest version of the entry a signer confirmed for its current blob: what an unversioned release outside `display` takes. */
export function lastSignerConfirmedVersion(db: Db, entryId: string): number | null {
  return (db.prepare(`SELECT max(e.n) AS n FROM sealed_event e WHERE e.entry_id = ? AND ${CONFIRM_OF_CURRENT} AND e.by <> 'policy'`).get(entryId) as { n: number | null }).n;
}
