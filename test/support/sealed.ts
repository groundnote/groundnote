import { createHash } from "node:crypto";
import type { Db } from "../../src/db/connection.js";

// Invented rows of the sealed tables (migration 0040) for scope `acme`: no real key, signature or value. The blob is the
// age header and invented bytes, not a decryptable file.

export const SEALED_AT = "2026-11-10T09:00:00Z";
export const SIGNATURE = "-----BEGIN SSH SIGNATURE-----\nU1NIU0lHZXJmdW5kZW4=\n-----END SSH SIGNATURE-----\n";
export const FINGERPRINT = `SHA256:${"erfunden".repeat(5)}123`;
export const HOLDER = "h-a1b2c3d4";

export type SealedRow = Record<string, string | number | Buffer | null>;

export function sealedInsert(db: Db, table: string, row: SealedRow): void {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map((c) => `@${c}`).join(", ")})`).run(row);
}

export function ageBlob(marker: string): Buffer {
  return Buffer.concat([Buffer.from("age-encryption.org/v1\n-> X25519 erfunden\n--- erfunden\n", "utf8"), Buffer.from(marker, "utf8")]);
}

export function sha256(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export function recipientSet(tier: "strict" | "standard", epoch: number, overrides: SealedRow = {}, scope = "acme"): SealedRow {
  return {
    tier, epoch, statement: JSON.stringify({ v: 1, instance: "acme", scope, tier, epoch, created_at: SEALED_AT }),
    signature: SIGNATURE, signer_fingerprint: FINGERPRINT, received_at: SEALED_AT, ...overrides,
  };
}

export function entry(seq: number, overrides: SealedRow = {}): SealedRow {
  return {
    id: `acme-s${String(seq).padStart(4, "0")}`, seq, kind: "tax-id", form: "value", origin: "person",
    created_at: SEALED_AT, created_by: "person:1", ...overrides,
  };
}

export function sealedVersion(entryId: string, n: number, overrides: SealedRow = {}): SealedRow {
  return {
    entry_id: entryId, n, valid_until: null, document_date: null, media_type: null, size_bucket: 256,
    created_at: SEALED_AT, created_by: "person:1", ...overrides,
  };
}

export function subject(entryId: string, n: number, seq: number, overrides: SealedRow = {}): SealedRow {
  return {
    entry_id: entryId, n, seq, subject_type: "unresolved", subject_ref: null, subject_label: null,
    by: "service:1", at: SEALED_AT, ...overrides,
  };
}

export function blob(entryId: string, n: number, gen: number, content: Buffer, overrides: SealedRow = {}): SealedRow {
  return { entry_id: entryId, n, gen, tier: "standard", epoch: 1, blob: content, blob_sha256: sha256(content), ...overrides };
}

export function blobCheck(entryId: string, n: number, gen: number, hash: string, overrides: SealedRow = {}): SealedRow {
  const sid = entryId.slice("acme-".length);
  const statement = { v: 1, instance: "acme", scope: "acme", sid, n, blob_sha256: hash, holder: HOLDER, verify_kind: "structural", ok: true, at: SEALED_AT };
  return {
    entry_id: entryId, n, gen, blob_sha256: hash, verify_kind: "structural", ok: 1, holder_id: HOLDER,
    statement: JSON.stringify(statement), signature: SIGNATURE, checked_at: SEALED_AT, ...overrides,
  };
}

/** An interactive holder's confirmation of a stored epoch (migration 0041); the set hash is invented. */
export function pinConfirm(tier: "strict" | "standard", epoch: number, overrides: SealedRow = {}, statement: Record<string, unknown> = {}): SealedRow {
  const setSha256 = "c".repeat(64);
  const signed = { v: 1, instance: "acme", scope: "acme", tier, epoch, set_sha256: setSha256, holder: HOLDER, at: SEALED_AT, ...statement };
  return {
    tier, epoch, holder_id: HOLDER, set_sha256: setSha256, statement: JSON.stringify(signed), signature: SIGNATURE, received_at: SEALED_AT, ...overrides,
  };
}

/**
 * One row or more in every sealed table: a value entry whose subject is entity `acme-e0001` (which must exist), and a
 * document entry sealed at intake whose unresolved subject a later row resolved to an external key.
 */
export function seedSealed(db: Db): void {
  sealedInsert(db, "sealed_recipient_set", recipientSet("strict", 1));
  sealedInsert(db, "sealed_recipient_set", recipientSet("standard", 1));
  sealedInsert(db, "sealed_pin_confirm", pinConfirm("standard", 1));
  sealedInsert(db, "sealed_entry", entry(1));
  sealedInsert(db, "sealed_entry", entry(2, { kind: "id-card-scan", form: "document", origin: "intake:acme-c0001", created_by: "service:1" }));
  sealedInsert(db, "sealed_version", sealedVersion("acme-s0001", 1));
  sealedInsert(db, "sealed_version", sealedVersion("acme-s0002", 1, { media_type: "application/pdf", size_bucket: 65536, document_date: "2026-10-01", created_by: "service:1" }));
  sealedInsert(db, "sealed_version_subject", subject("acme-s0001", 1, 1, { subject_type: "entity", subject_ref: "entity/acme-e0001", subject_label: "Name acme-e0001", by: "person:1" }));
  sealedInsert(db, "sealed_version_subject", subject("acme-s0002", 1, 1));
  sealedInsert(db, "sealed_version_subject", subject("acme-s0002", 1, 2, { subject_type: "external", subject_ref: "crm:K-1001", by: "person:1" }));
  const value = ageBlob("erfundener Wert");
  sealedInsert(db, "sealed_blob", blob("acme-s0001", 1, 1, value));
  sealedInsert(db, "sealed_blob", blob("acme-s0002", 1, 1, ageBlob("erfundenes Dokument"), { tier: "strict" }));
  sealedInsert(db, "sealed_blob_check", blobCheck("acme-s0001", 1, 1, sha256(value)));
}

/** Scope migration 0046 (4b, D434): one operation naming the label of `seedSealed`, its signature and its revoke-op. */
export function seedOperations(db: Db): void {
  const op = "op-abcdef123456";
  sealedInsert(db, "sealed_operation", { op, statement: JSON.stringify({ op, refs: [{ ref: "groundnote:sealed/acme/s0001@1", subject_label: "Name acme-e0001" }] }), drafted_by: "person:1", drafted_at: "2026-11-02T10:00:00Z" });
  sealedInsert(db, "sealed_operation_signature", { op, signature: "erfundene Signatur", signer_fingerprint: `SHA256:${"B".repeat(43)}`, signed_at: "2026-11-02T10:05:00Z" });
  sealedInsert(db, "sealed_operation_revoke", { op, statement: JSON.stringify({ action: "revoke-op", target: op }), signature: "erfundene Signatur", signer_fingerprint: `SHA256:${"B".repeat(43)}`, received_at: "2026-11-02T11:00:00Z" });
}

/** Scope migration 0048 (16.14 4e-1b): the signed days of the document version of `seedSealed`. */
export function seedDates(db: Db): void {
  const statement = JSON.stringify({ v: 1, instance: "acme", scope: "acme", sid: "s0002", n: 1, blob_sha256: "a".repeat(64), strict_epoch: 1, valid_until: null, document_date: "2026-10-01", at: SEALED_AT });
  sealedInsert(db, "sealed_version_dates", { entry_id: "acme-s0002", n: 1, statement, signature: "erfundene Datumssignatur", signer_fingerprint: `SHA256:${"D".repeat(43)}`, received_at: SEALED_AT });
}

/**
 * Scope migration 0051 (§16.17 4g-1): a release of the value version of `seedSealed` under the operation of
 * `seedOperations`, its outcome and report by `HOLDER`, and a signer's confirmation naming the subject's label.
 */
export function seedReleases(db: Db): void {
  const release = "rel-abcdef123456";
  const op = "op-abcdef123456";
  const hash = sha256(ageBlob("erfundener Wert"));
  sealedInsert(db, "sealed_release", {
    id: release, op, ref: "groundnote:sealed/acme/s0001", entry_id: "acme-s0001", n: 1, sink: "endpoint:tax-office", requester_grant: "service:3",
    requested_at: "2026-11-10T10:00:00Z", expires_at: "2026-11-10T10:05:00Z", blob_sha256: hash, epoch: 1,
  });
  const outcome = { v: 1, instance: "acme", scope: "acme", holder: HOLDER, release_id: release, op, ref: "groundnote:sealed/acme/s0001@1", blob_sha256: hash, outcome: "released", reason: null, sink: "endpoint:tax-office", decided_at: "2026-11-10T10:01:00Z" };
  sealedInsert(db, "sealed_release_outcome", { release_id: release, outcome: "released", reason_code: null, holder_id: HOLDER, statement: JSON.stringify(outcome), holder_sig: SIGNATURE, decided_at: "2026-11-10T10:01:00Z" });
  const report = { v: 1, instance: "acme", scope: "acme", holder: HOLDER, release_id: release, op, sink: "endpoint:tax-office", delivered_at: "2026-11-10T10:02:00Z" };
  sealedInsert(db, "sealed_release_delivery", { release_id: release, holder_id: HOLDER, statement: JSON.stringify(report), signature: SIGNATURE, delivered_at: "2026-11-10T10:02:00Z" });
  const confirm = { v: 1, instance: "acme", scope: "acme", sid: "s0001", n: 1, blob_sha256: hash, subject: { type: "entity", ref: "entity/acme-e0001" }, subject_label: "Name acme-e0001", at: SEALED_AT };
  sealedInsert(db, "sealed_event", { entry_id: "acme-s0001", n: 1, blob_sha256: hash, kind: "confirm", at: SEALED_AT, by: FINGERPRINT, statement: JSON.stringify(confirm), signature: SIGNATURE, reason_code: null });
}

export const RUN = "rs-abcdef123456";

/** A row of `sealed_reseal_run` (scope migration 0054, 16.19 4j-1): a run of `HOLDER` in standard epoch 1. */
export function resealRun(overrides: SealedRow = {}, statement: Record<string, unknown> = {}): SealedRow {
  const signed = { v: 1, instance: "acme", scope: "acme", holder: HOLDER, run: RUN, tier: "standard", epoch: 1, set_sha256: "c".repeat(64), started_at: SEALED_AT, ...statement };
  return { id: RUN, tier: "standard", epoch: 1, holder_id: HOLDER, set_sha256: "c".repeat(64), started_at: SEALED_AT, statement: JSON.stringify(signed), signature: SIGNATURE, received_at: SEALED_AT, ...overrides };
}

/** A row of `sealed_reseal_map` of `RUN` for a version of scope `acme`, from `old` to `next`. */
export function resealMap(entryId: string, n: number, old: string, next: string, overrides: SealedRow = {}, statement: Record<string, unknown> = {}): SealedRow {
  const signed = { v: 1, instance: "acme", scope: "acme", holder: HOLDER, run: RUN, sid: entryId.slice("acme-".length), n, old_sha256: old, new_sha256: next, at: SEALED_AT, ...statement };
  return { run_id: RUN, entry_id: entryId, n, old_sha256: old, new_sha256: next, holder_id: HOLDER, statement: JSON.stringify(signed), signature: SIGNATURE, received_at: SEALED_AT, ...overrides };
}

/**
 * The next generation of a version as only a re-seal writes it (0054): the run of `HOLDER` in standard epoch 1 unless
 * stored, the map from the current blob to `content`, and `content` as the next generation in epoch 1.
 */
export function seedResealed(db: Db, entryId: string, n: number, content: Buffer): void {
  if (db.prepare("SELECT 1 FROM sealed_reseal_run WHERE id = ?").get(RUN) === undefined) sealedInsert(db, "sealed_reseal_run", resealRun());
  const current = db.prepare("SELECT gen, blob_sha256 FROM sealed_blob WHERE entry_id = ? AND n = ? ORDER BY gen DESC LIMIT 1").get(entryId, n) as { gen: number; blob_sha256: string };
  sealedInsert(db, "sealed_reseal_map", resealMap(entryId, n, current.blob_sha256, sha256(content)));
  sealedInsert(db, "sealed_blob", blob(entryId, n, current.gen + 1, content));
}

/** Scope migration 0054: the value version of `seedSealed` re-sealed once by `RUN`, and the run's end. */
export function seedReseal(db: Db): void {
  seedResealed(db, "acme-s0001", 1, ageBlob("erfundener Wert, neu versiegelt"));
  const end = { v: 1, instance: "acme", scope: "acme", holder: HOLDER, run: RUN, count: 1, ended_at: "2026-11-10T09:05:00Z" };
  sealedInsert(db, "sealed_reseal_run_end", { run_id: RUN, count: 1, ended_at: end.ended_at, statement: JSON.stringify(end), signature: SIGNATURE, received_at: end.ended_at });
}
