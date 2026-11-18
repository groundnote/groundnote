import { describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { canonicalJson } from "../../src/sealed/chain.js";
import { entryLocked, lastConfirmedVersion, lastSignerConfirmedVersion, releasable, signerConfirm, versionStatus } from "../../src/sealed/events.js";
import { insert } from "../support/db.js";
import { addEntity, emptyScope, entityVersion } from "../support/redaction.js";
import { ageBlob, blob, entry, FINGERPRINT, SIGNATURE, sealedInsert, sealedVersion, seedResealed, seedSealed, sha256, subject } from "../support/sealed.js";

// The reader of `sealed_event` (architecture.md §16.6, §16.17 4g-1). PR 4 has no writer, so the rows are fixtures (R8).
// Names, keys and signatures are invented.

const ENTITY = "acme-e0001";
const A = "Name acme-e0001";
const B = "Erika Muster";
const BLOB = sha256(ageBlob("erfundener Wert"));
const OTHER_SIGNER = `SHA256:${"Z".repeat(43)}`;

function seeded(): Db {
  const db = emptyScope();
  addEntity(db, 1, null);
  seedSealed(db);
  return db;
}

let reviewSeq = 0;
/** A person's single confirmation of the entity's version `version` (the confirmed name of §16.4). */
function confirmName(db: Db, version: number): void {
  reviewSeq += 1;
  const seq = (db.prepare("SELECT coalesce(max(seq), 0) + 1 AS seq FROM review").get() as { seq: number }).seq;
  insert(db, "review", {
    seq, id: `acme-r${String(seq).padStart(4, "0")}`, target: `entity/${ENTITY}@${String(version)}`, verdict: "confirm", via: "single",
    decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: `2026-11-10T1${String(reviewSeq % 10)}:00:00Z`, reason: null, new_version: null,
  });
}

/** The entity gets the name in a new version, a person confirms it singly, and the store appends the subject row (16.4). */
function rename(db: Db, version: number, name: string, rowSeq: number): void {
  insert(db, "entity_version", entityVersion(ENTITY, { version, name, change: "update", changed_at: `2026-11-10T0${String(version)}:00:00Z` }));
  confirmName(db, version);
  sealedInsert(db, "sealed_version_subject", subject("acme-s0001", 1, rowSeq, { subject_type: "entity", subject_ref: `entity/${ENTITY}`, subject_label: name, by: "person:1" }));
}

function confirmEvent(db: Db, at: string, label: string, overrides: Record<string, string | number | null> = {}): void {
  const n = typeof overrides.n === "number" ? overrides.n : 1;
  const hash = typeof overrides.blob_sha256 === "string" ? overrides.blob_sha256 : BLOB;
  const statement = { v: 1, instance: "acme", scope: "acme", sid: "s0001", n, blob_sha256: hash, subject: { type: "entity", ref: `entity/${ENTITY}` }, subject_label: label, at };
  sealedInsert(db, "sealed_event", { entry_id: "acme-s0001", n, blob_sha256: hash, kind: "confirm", at, by: FINGERPRINT, statement: canonicalJson(statement), signature: SIGNATURE, reason_code: null, ...overrides });
}

function policyEvent(db: Db, n = 1, hash = BLOB): void {
  const statement = { v: 1, instance: "acme", scope: "acme", sid: "s0001", n, blob_sha256: hash, subject: { type: "entity", ref: `entity/${ENTITY}` }, subject_label: A, at: "2026-11-10T09:30:00Z" };
  sealedInsert(db, "sealed_event", { entry_id: "acme-s0001", n, blob_sha256: hash, kind: "confirm", at: "2026-11-10T09:30:00Z", by: "policy", statement: JSON.stringify(statement), signature: null, reason_code: null });
}

function lockEvent(db: Db, kind: "lock" | "unlock", at: string): void {
  const statement = { v: 1, instance: "acme", scope: "acme", action: kind, target: "s0001", at };
  sealedInsert(db, "sealed_event", { entry_id: "acme-s0001", n: null, blob_sha256: null, kind, at, by: FINGERPRINT, statement: JSON.stringify(statement), signature: SIGNATURE, reason_code: null });
}

/** Version 2 of `acme-s0001`, with its own blob and the same subject; nobody confirmed it. */
function secondVersion(db: Db): string {
  const content = ageBlob("erfundener zweiter Wert");
  sealedInsert(db, "sealed_version", sealedVersion("acme-s0001", 2));
  sealedInsert(db, "sealed_version_subject", subject("acme-s0001", 2, 1, { subject_type: "entity", subject_ref: `entity/${ENTITY}`, subject_label: A, by: "person:1" }));
  sealedInsert(db, "sealed_blob", blob("acme-s0001", 2, 1, content));
  return sha256(content);
}

describe("sealed events: status and releasability (16.6)", () => {
  it("pending without a confirmation: sealed-pending, no confirmed version", () => {
    const db = seeded();
    confirmName(db, 1);
    expect(versionStatus(db, "acme-s0001", 1)).toEqual({ status: "pending", confirmedBy: null, locked: false });
    expect(releasable(db, "acme-s0001", 1)).toEqual({ ok: false, code: "sealed-pending" });
    expect(lastConfirmedVersion(db, "acme-s0001")).toBeNull();
    expect(lastSignerConfirmedVersion(db, "acme-s0001")).toBeNull();
    expect(signerConfirm(db, "acme-s0001", 1)).toBeUndefined();
  });

  it("a policy confirmation is active and never releasable outside display", () => {
    const db = seeded();
    confirmName(db, 1);
    policyEvent(db);
    expect(versionStatus(db, "acme-s0001", 1)).toEqual({ status: "active", confirmedBy: "policy", locked: false });
    expect(releasable(db, "acme-s0001", 1)).toEqual({ ok: false, code: "sealed-unconfirmed" });
    expect(lastConfirmedVersion(db, "acme-s0001")).toBe(1);
    expect(lastSignerConfirmedVersion(db, "acme-s0001")).toBeNull();
  });

  it("a signer confirmation releases only while the current label is confirmed and equal to it", () => {
    const db = seeded();
    confirmEvent(db, "2026-11-10T09:10:00Z", A);
    policyEvent(db);
    expect(versionStatus(db, "acme-s0001", 1)).toEqual({ status: "active", confirmedBy: "signer", locked: false });
    expect(releasable(db, "acme-s0001", 1)).toEqual({ ok: false, code: "sealed-unconfirmed" });
    confirmName(db, 1);
    const ok = releasable(db, "acme-s0001", 1);
    expect(ok.ok && ok.confirm.statement.subject_label).toBe(A);
    expect(lastSignerConfirmedVersion(db, "acme-s0001")).toBe(1);
  });

  it("A, B and A again: A's confirmation counts again without one of B, not after one of B", () => {
    const db = seeded();
    confirmName(db, 1);
    confirmEvent(db, "2026-11-10T09:10:00Z", A);
    expect(releasable(db, "acme-s0001", 1).ok).toBe(true);
    rename(db, 2, B, 2);
    expect(releasable(db, "acme-s0001", 1)).toEqual({ ok: false, code: "sealed-unconfirmed" });
    rename(db, 3, A, 3);
    expect(releasable(db, "acme-s0001", 1).ok).toBe(true);

    const other = seeded();
    confirmName(other, 1);
    confirmEvent(other, "2026-11-10T09:10:00Z", A);
    rename(other, 2, B, 2);
    confirmEvent(other, "2026-11-10T09:20:00Z", B, { by: OTHER_SIGNER });
    expect(releasable(other, "acme-s0001", 1).ok).toBe(true);
    rename(other, 3, A, 3);
    expect(signerConfirm(other, "acme-s0001", 1)?.statement.subject_label).toBe(B);
    expect(releasable(other, "acme-s0001", 1)).toEqual({ ok: false, code: "sealed-unconfirmed" });
    confirmEvent(other, "2026-11-10T09:30:00Z", A);
    expect(releasable(other, "acme-s0001", 1).ok).toBe(true);
  });

  it("the greatest at decides, not the insert order", () => {
    const db = seeded();
    confirmName(db, 1);
    confirmEvent(db, "2026-11-10T09:20:00Z", A);
    confirmEvent(db, "2026-11-10T09:10:00.500Z", B);
    expect(signerConfirm(db, "acme-s0001", 1)?.at).toBe("2026-11-10T09:20:00Z");
    expect(releasable(db, "acme-s0001", 1).ok).toBe(true);
  });

  it("a newer pending version does not displace the last confirmed one", () => {
    const db = seeded();
    confirmName(db, 1);
    confirmEvent(db, "2026-11-10T09:10:00Z", A);
    secondVersion(db);
    expect(versionStatus(db, "acme-s0001", 2).status).toBe("pending");
    expect(lastConfirmedVersion(db, "acme-s0001")).toBe(1);
    expect(lastSignerConfirmedVersion(db, "acme-s0001")).toBe(1);
  });

  it("a confirmation of an earlier blob counts for the current one through the stored chain of maps (16.19 4j-2)", () => {
    const db = seeded();
    confirmName(db, 1);
    confirmEvent(db, "2026-11-10T09:10:00Z", A);
    seedResealed(db, "acme-s0001", 1, ageBlob("erfundener Wert, neu versiegelt"));
    seedResealed(db, "acme-s0001", 1, ageBlob("erfundener Wert, zweimal neu versiegelt"));
    expect(versionStatus(db, "acme-s0001", 1)).toEqual({ status: "active", confirmedBy: "signer", locked: false });
    expect(releasable(db, "acme-s0001", 1)).toMatchObject({ ok: true });
    expect(lastConfirmedVersion(db, "acme-s0001")).toBe(1);
    expect(lastSignerConfirmedVersion(db, "acme-s0001")).toBe(1);
  });

  it("without a stored map from the confirmed blob a later generation counts no confirmation (16.19 4j-2)", () => {
    const db = seeded();
    confirmName(db, 1);
    confirmEvent(db, "2026-11-10T09:10:00Z", A);
    // A store whose guard of 0054 is gone: generation 2 stands without its map, as no store of the service holds it.
    db.exec("DROP TRIGGER sealed_blob_resealed");
    sealedInsert(db, "sealed_blob", blob("acme-s0001", 1, 2, ageBlob("erfundener Wert, ohne Abbildung")));
    expect(versionStatus(db, "acme-s0001", 1).status).toBe("pending");
    expect(releasable(db, "acme-s0001", 1)).toEqual({ ok: false, code: "sealed-pending" });
    expect(lastConfirmedVersion(db, "acme-s0001")).toBeNull();
  });

  it("a lock covers the entry until an unlock with a greater at", () => {
    const db = seeded();
    const event = (kind: "lock" | "unlock", at: string): void => {
      const statement = { v: 1, instance: "acme", scope: "acme", action: kind, target: "s0001", at };
      sealedInsert(db, "sealed_event", { entry_id: "acme-s0001", n: null, blob_sha256: null, kind, at, by: FINGERPRINT, statement: JSON.stringify(statement), signature: SIGNATURE, reason_code: null });
    };
    expect(entryLocked(db, "acme-s0001")).toBe(false);
    event("lock", "2026-11-10T09:10:00Z");
    expect(versionStatus(db, "acme-s0001", 1).locked).toBe(true);
    event("unlock", "2026-11-10T09:05:00Z");
    expect(entryLocked(db, "acme-s0001")).toBe(true);
    event("unlock", "2026-11-10T09:15:00Z");
    expect(entryLocked(db, "acme-s0001")).toBe(false);
  });

  it("a lock and an unlock at the same instant leave the entry locked (R1, S2)", () => {
    const db = seeded();
    lockEvent(db, "unlock", "2026-11-10T09:10:00Z");
    lockEvent(db, "lock", "2026-11-10T09:10:00.000Z");
    expect(entryLocked(db, "acme-s0001")).toBe(true);
  });

  it("an at below milliseconds is refused; one millisecond apart orders by at, not by insert order (S1)", () => {
    const db = seeded();
    confirmName(db, 1);
    expect(() => { confirmEvent(db, "2026-11-10T09:10:00.0004Z", B); }).toThrow(/CHECK/);
    expect(() => { lockEvent(db, "lock", "2026-11-10T09:10:00.0004Z"); }).toThrow(/CHECK/);
    confirmEvent(db, "2026-11-10T09:10:00.002Z", A);
    confirmEvent(db, "2026-11-10T09:10:00.001Z", B);
    expect(signerConfirm(db, "acme-s0001", 1)?.statement.subject_label).toBe(A);
    lockEvent(db, "lock", "2026-11-10T09:20:00.002Z");
    lockEvent(db, "unlock", "2026-11-10T09:20:00.001Z");
    expect(entryLocked(db, "acme-s0001")).toBe(true);
    lockEvent(db, "unlock", "2026-11-10T09:20:00.003Z");
    expect(entryLocked(db, "acme-s0001")).toBe(false);
  });

  it("an external subject matches by system and key alone; an unresolved one never (R5)", () => {
    const db = seeded();
    const document = sha256(ageBlob("erfundenes Dokument"));
    const external = (key: string, at: string): void => {
      const statement = { v: 1, instance: "acme", scope: "acme", sid: "s0002", n: 1, blob_sha256: document, subject: { type: "external", system: "crm", key }, at };
      sealedInsert(db, "sealed_event", { entry_id: "acme-s0002", n: 1, blob_sha256: document, kind: "confirm", at, by: FINGERPRINT, statement: canonicalJson(statement), signature: SIGNATURE, reason_code: null });
    };
    external("K-9999", "2026-11-10T09:10:00Z");
    expect(releasable(db, "acme-s0002", 1)).toEqual({ ok: false, code: "sealed-unconfirmed" });
    external("K-1001", "2026-11-10T09:20:00Z");
    expect(releasable(db, "acme-s0002", 1).ok).toBe(true);

    const content = ageBlob("erfundener dritter Wert");
    const hash = sha256(content);
    sealedInsert(db, "sealed_entry", entry(3));
    sealedInsert(db, "sealed_version", sealedVersion("acme-s0003", 1));
    sealedInsert(db, "sealed_version_subject", subject("acme-s0003", 1, 1));
    sealedInsert(db, "sealed_blob", blob("acme-s0003", 1, 1, content));
    const unresolved = (subjectOf: Record<string, unknown>, label: string | undefined, at: string): void => {
      const statement = { v: 1, instance: "acme", scope: "acme", sid: "s0003", n: 1, blob_sha256: hash, subject: subjectOf, ...(label === undefined ? {} : { subject_label: label }), at };
      sealedInsert(db, "sealed_event", { entry_id: "acme-s0003", n: 1, blob_sha256: hash, kind: "confirm", at, by: FINGERPRINT, statement: canonicalJson(statement), signature: SIGNATURE, reason_code: null });
    };
    unresolved({ type: "unresolved" }, undefined, "2026-11-10T09:10:00Z");
    expect(releasable(db, "acme-s0003", 1)).toEqual({ ok: false, code: "sealed-unconfirmed" });
    confirmName(db, 1);
    unresolved({ type: "entity", ref: `entity/${ENTITY}` }, A, "2026-11-10T09:20:00Z");
    expect(releasable(db, "acme-s0003", 1)).toEqual({ ok: false, code: "sealed-unconfirmed" });
  });
});
