import { describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { emptyScope } from "../support/redaction.js";
import { ageBlob, blob, entry, pinConfirm, recipientSet, sealedInsert, sealedVersion, type SealedRow } from "../support/sealed.js";

// Migration 0041 (D421): the interactive holder's pin confirmations. Invented rows only; nothing here is a real signature.

function filled(): Db {
  const db = emptyScope();
  sealedInsert(db, "sealed_recipient_set", recipientSet("strict", 1));
  sealedInsert(db, "sealed_recipient_set", recipientSet("strict", 2));
  sealedInsert(db, "sealed_recipient_set", recipientSet("standard", 1));
  return db;
}

function probe(db: Db, row: SealedRow): string | null {
  try {
    sealedInsert(db, "sealed_pin_confirm", row);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

describe("migration 0041 sealed_pin_confirm", () => {
  it("takes a confirmation of a stored epoch after the first", () => {
    const db = filled();
    expect(probe(db, pinConfirm("strict", 2))).toBeNull();
    expect(probe(db, pinConfirm("standard", 1))).toBeNull();
    expect(db.prepare("SELECT count(*) AS n FROM sealed_pin_confirm").get()).toEqual({ n: 2 });
  });

  it("is append-only and keyed by epoch and holder", () => {
    const db = filled();
    sealedInsert(db, "sealed_pin_confirm", pinConfirm("strict", 2));
    expect(() => db.prepare("UPDATE sealed_pin_confirm SET received_at = received_at").run()).toThrow(/append-only/);
    expect(() => db.prepare("DELETE FROM sealed_pin_confirm").run()).toThrow(/append-only/);
    expect(probe(db, pinConfirm("strict", 2))).toMatch(/UNIQUE|PRIMARY/);
  });

  it("takes a confirmation of strict epoch 1 since migration 0042 (D423)", () => {
    expect(probe(filled(), pinConfirm("strict", 1))).toBeNull();
  });

  it("refuses a confirmation and a blob of an epoch a stored rebase voided (0042, D423)", () => {
    const db = filled();
    const statement = JSON.stringify({ v: 1, instance: "acme", scope: "acme", tier: "strict", epoch: 3, created_at: "2026-11-10T09:00:00Z", supersedes: { base: 1, base_sha256: "a".repeat(64), voided: ["b".repeat(64)] } });
    sealedInsert(db, "sealed_recipient_set", recipientSet("strict", 3, { statement }));
    expect(probe(db, pinConfirm("strict", 2))).toBe("sealed-epoch-voided");
    expect(probe(db, pinConfirm("strict", 1))).toBeNull();
    expect(probe(db, pinConfirm("strict", 3))).toBeNull();
    sealedInsert(db, "sealed_entry", entry(1));
    sealedInsert(db, "sealed_version", sealedVersion("acme-s0001", 1));
    expect(() => {
      sealedInsert(db, "sealed_blob", blob("acme-s0001", 1, 1, ageBlob("erfunden"), { tier: "strict", epoch: 2 }));
    }).toThrow("sealed-epoch-voided");
  });

  it("refuses an epoch that is not stored", () => {
    expect(probe(filled(), pinConfirm("strict", 3))).toMatch(/FOREIGN KEY/);
  });

  it("binds the statement to the scope and to the instance of the epoch", () => {
    const db = filled();
    expect(probe(db, pinConfirm("strict", 2, {}, { scope: "beta" }))).toBe("sealed-not-in-scope");
    expect(probe(db, pinConfirm("strict", 2, {}, { instance: "other" }))).toBe("sealed-not-in-scope");
  });

  it("repeats tier, epoch, holder and set hash of the statement", () => {
    const db = filled();
    expect(probe(db, pinConfirm("strict", 2, {}, { epoch: 1 }))).toMatch(/CHECK/);
    expect(probe(db, pinConfirm("strict", 2, {}, { holder: "h-zzzzzzzz" }))).toMatch(/CHECK/);
    expect(probe(db, pinConfirm("strict", 2, {}, { set_sha256: "d".repeat(64) }))).toMatch(/CHECK/);
    expect(probe(db, pinConfirm("strict", 2, {}, { tier: "standard" }))).toMatch(/CHECK/);
  });

  it("binds the storage class and the shape of every column", () => {
    const db = filled();
    expect(probe(db, pinConfirm("strict", 2, { epoch: 2.5 }))).toMatch(/CHECK/);
    expect(probe(db, pinConfirm("strict", 2, { holder_id: "holder-1" }))).toMatch(/CHECK/);
    expect(probe(db, pinConfirm("strict", 2, { signature: "sig" }))).toMatch(/CHECK/);
    expect(probe(db, pinConfirm("strict", 2, { statement: "[]" }))).toBe("sealed-not-in-scope");
    expect(probe(db, pinConfirm("strict", 2, { received_at: "2026-13-10T09:00:00Z" }))).toMatch(/CHECK/);
    expect(probe(db, pinConfirm("strict", 2, {}, { at: "2026-11-10 09:00" }))).toMatch(/CHECK/);
  });

  it("refuses a confirmation signed before the epoch was drafted or more than five minutes after it arrived", () => {
    const db = filled();
    expect(probe(db, pinConfirm("strict", 2, {}, { at: "2026-11-10T08:59:59Z" }))).toBe("sealed-pin-confirm-time");
    expect(probe(db, pinConfirm("strict", 2, {}, { at: "2026-11-10T09:05:01Z" }))).toBe("sealed-pin-confirm-time");
    expect(probe(db, pinConfirm("strict", 2, {}, { at: "2026-11-10T09:05:00Z" }))).toBeNull();
  });
});
