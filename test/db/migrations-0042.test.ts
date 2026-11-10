import { describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { emptyScope } from "../support/redaction.js";
import { ageBlob, blob, entry, pinConfirm, recipientSet, sealedInsert, sealedVersion, type SealedRow } from "../support/sealed.js";

// Migration 0042 (D423): rebase of a recipient chain. Invented rows only; nothing here is a real signature.

const SEALED_AT = "2026-11-10T09:00:00Z";

function statement(tier: "strict" | "standard", epoch: number, extra: object = {}): string {
  return JSON.stringify({ v: 1, instance: "acme", scope: "acme", tier, epoch, created_at: SEALED_AT, ...extra });
}

/** Strict 1 and 2, standard 1 on strict 2, and strict 3 rebasing on strict 1, so strict 2 is voided. */
function rebased(): Db {
  const db = emptyScope();
  sealedInsert(db, "sealed_recipient_set", recipientSet("strict", 1));
  sealedInsert(db, "sealed_recipient_set", recipientSet("strict", 2));
  sealedInsert(db, "sealed_recipient_set", recipientSet("standard", 1, { statement: statement("standard", 1, { strict_epoch: 2 }) }));
  sealedInsert(db, "sealed_recipient_set", recipientSet("strict", 3, { statement: statement("strict", 3, { supersedes: { base: 1, base_sha256: "a".repeat(64), voided: ["b".repeat(64)] } }) }));
  sealedInsert(db, "sealed_entry", entry(1));
  sealedInsert(db, "sealed_version", sealedVersion("acme-s0001", 1));
  return db;
}

function probe(db: Db, table: string, row: SealedRow): string | null {
  try {
    sealedInsert(db, table, row);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

describe("migration 0042 sealed rebase", () => {
  it("takes a confirmation of strict epoch 1", () => {
    const db = emptyScope();
    sealedInsert(db, "sealed_recipient_set", recipientSet("strict", 1));
    expect(probe(db, "sealed_pin_confirm", pinConfirm("strict", 1))).toBeNull();
  });

  it("refuses a confirmation and a blob of an epoch a stored rebase voided", () => {
    const db = rebased();
    expect(probe(db, "sealed_pin_confirm", pinConfirm("strict", 2))).toBe("sealed-epoch-voided");
    expect(probe(db, "sealed_pin_confirm", pinConfirm("strict", 1))).toBeNull();
    expect(probe(db, "sealed_pin_confirm", pinConfirm("strict", 3))).toBeNull();
    expect(probe(db, "sealed_blob", blob("acme-s0001", 1, 1, ageBlob("erfunden"), { tier: "strict", epoch: 2 }))).toBe("sealed-epoch-voided");
  });

  it("refuses a confirmation and a blob of a standard epoch whose strict_epoch is voided", () => {
    const db = rebased();
    expect(probe(db, "sealed_pin_confirm", pinConfirm("standard", 1))).toBe("sealed-epoch-voided");
    expect(probe(db, "sealed_blob", blob("acme-s0001", 1, 1, ageBlob("erfunden"), { tier: "standard", epoch: 1 }))).toBe("sealed-epoch-voided");
  });
});
