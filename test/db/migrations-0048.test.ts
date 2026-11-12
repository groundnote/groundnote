import { describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { addEntity, emptyScope } from "../support/redaction.js";
import { sealedInsert, seedSealed, type SealedRow } from "../support/sealed.js";

// Scope migration 0048 `sealed_version_dates` (architecture.md §16.4, §16.14 4e-1b). Invented data only.

const FINGERPRINT = `SHA256:${"C".repeat(43)}`;

function datesRow(entryId: string, n: number, overrides: SealedRow = {}): SealedRow {
  const [scope, sid] = [entryId.slice(0, entryId.indexOf("-")), entryId.slice(entryId.indexOf("-") + 1)];
  const statement = JSON.stringify({ v: 1, instance: "inst-a", scope, sid, n, blob_sha256: "a".repeat(64), strict_epoch: 1, valid_until: "2027-01-31", document_date: null, at: "2026-11-12T10:00:00Z" });
  return { entry_id: entryId, n, statement, signature: "erfundene Signatur", signer_fingerprint: FINGERPRINT, received_at: "2026-11-12T10:00:01Z", ...overrides };
}

function seeded(): Db {
  const db = emptyScope();
  addEntity(db, 1, null);
  seedSealed(db);
  return db;
}

describe("migration 0048 sealed_version_dates", () => {
  it("takes one row per existing version", () => {
    const db = seeded();
    sealedInsert(db, "sealed_version_dates", datesRow("acme-s0001", 1));
    expect(db.prepare("SELECT entry_id, n, signer_fingerprint FROM sealed_version_dates").all()).toEqual([{ entry_id: "acme-s0001", n: 1, signer_fingerprint: FINGERPRINT }]);
    expect(() => {
      sealedInsert(db, "sealed_version_dates", datesRow("acme-s0001", 1, { received_at: "2026-11-12T11:00:00Z" }));
    }).toThrow(/UNIQUE|PRIMARY KEY/);
  });

  it("refuses an unknown version, whatever the foreign keys say", () => {
    const db = seeded();
    db.pragma("foreign_keys = OFF");
    expect(() => {
      sealedInsert(db, "sealed_version_dates", datesRow("acme-s0009", 1));
    }).toThrow("sealed-version-unknown");
    expect(() => {
      sealedInsert(db, "sealed_version_dates", datesRow("acme-s0001", 2));
    }).toThrow("sealed-version-unknown");
  });

  it("is append-only", () => {
    const db = seeded();
    sealedInsert(db, "sealed_version_dates", datesRow("acme-s0001", 1));
    expect(() => db.prepare("UPDATE sealed_version_dates SET signature = 'x'").run()).toThrow("append-only");
    expect(() => db.prepare("DELETE FROM sealed_version_dates").run()).toThrow("append-only");
  });

  it("ties the statement to its row and checks the fingerprint's form", () => {
    const db = seeded();
    const other = datesRow("acme-s0002", 1);
    const cases: SealedRow[] = [{ statement: String(other.statement) }, { statement: "keine JSON" }, { statement: "[]" }, { signature: "" }, { signer_fingerprint: "SHA256:kurz" }];
    for (const overrides of cases) {
      expect(() => {
        sealedInsert(db, "sealed_version_dates", datesRow("acme-s0001", 1, overrides));
      }, JSON.stringify(overrides)).toThrow(/CHECK/);
    }
  });
});
