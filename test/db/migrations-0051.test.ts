import { describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { latestVersion, migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { openConnection } from "../../src/db/connection.js";
import { insert, NOW } from "../support/db.js";
import { addEntity, emptyScope } from "../support/redaction.js";
import { ageBlob, FINGERPRINT, HOLDER, SEALED_AT, SIGNATURE, sealedInsert, seedOperations, seedSealed, sha256, type SealedRow } from "../support/sealed.js";

// Scope migration 0051 `sealed_release`, `sealed_release_outcome`, `sealed_release_delivery`, `sealed_event`
// (architecture.md §16.4, §16.17 4g-1, D442). Invented data only.

const OP = "op-abcdef123456";
const REL = "rel-abcdef123456";
const BLOB = sha256(ageBlob("erfundener Wert"));
const REF = "groundnote:sealed/acme/s0001@1";

function seeded(): Db {
  const db = emptyScope();
  addEntity(db, 1, null);
  seedSealed(db);
  seedOperations(db);
  return db;
}

function release(overrides: SealedRow = {}): SealedRow {
  return {
    id: REL, op: OP, ref: "groundnote:sealed/acme/s0001", entry_id: "acme-s0001", n: 1, sink: "endpoint:tax-office", requester_grant: "service:3",
    requested_at: "2026-11-10T10:00:00Z", expires_at: "2026-11-10T10:05:00Z", blob_sha256: BLOB, epoch: 1, ...overrides,
  };
}

function outcome(overrides: SealedRow = {}, statement: Record<string, unknown> = {}): SealedRow {
  const signed = {
    v: 1, instance: "acme", scope: "acme", holder: HOLDER, release_id: REL, op: OP, ref: REF, blob_sha256: BLOB, outcome: "released",
    reason: null, sink: "endpoint:tax-office", decided_at: "2026-11-10T10:01:00Z", ...statement,
  };
  return { release_id: REL, outcome: "released", reason_code: null, holder_id: HOLDER, statement: JSON.stringify(signed), holder_sig: SIGNATURE, decided_at: "2026-11-10T10:01:00Z", ...overrides };
}

function reportRow(overrides: SealedRow = {}, statement: Record<string, unknown> = {}): SealedRow {
  const signed = { v: 1, instance: "acme", scope: "acme", holder: HOLDER, release_id: REL, op: OP, sink: "endpoint:tax-office", delivered_at: "2026-11-10T10:02:00Z", ...statement };
  return { release_id: REL, holder_id: HOLDER, statement: JSON.stringify(signed), signature: SIGNATURE, delivered_at: "2026-11-10T10:02:00Z", ...overrides };
}

function confirm(overrides: SealedRow = {}, statement: Record<string, unknown> = {}): SealedRow {
  const signed = { v: 1, instance: "acme", scope: "acme", sid: "s0001", n: 1, blob_sha256: BLOB, subject: { type: "entity", ref: "entity/acme-e0001" }, subject_label: "Name acme-e0001", at: SEALED_AT, ...statement };
  return { entry_id: "acme-s0001", n: 1, blob_sha256: BLOB, kind: "confirm", at: SEALED_AT, by: FINGERPRINT, statement: JSON.stringify(signed), signature: SIGNATURE, reason_code: null, ...overrides };
}

describe("migration 0051 sealed releases and events", () => {
  it("takes a request, one outcome and one report, and refuses a second of either", () => {
    const db = seeded();
    sealedInsert(db, "sealed_release", release());
    sealedInsert(db, "sealed_release_outcome", outcome());
    sealedInsert(db, "sealed_release_delivery", reportRow());
    expect(() => { sealedInsert(db, "sealed_release_outcome", outcome({ outcome: "denied", reason_code: "cap" }, { outcome: "denied", reason: "cap" })); }).toThrow(/UNIQUE|PRIMARY KEY/);
    expect(() => { sealedInsert(db, "sealed_release_outcome", outcome({ outcome: "expired", holder_id: null, statement: null, holder_sig: null })); }).toThrow(/UNIQUE|PRIMARY KEY/);
    expect(() => { sealedInsert(db, "sealed_release_delivery", reportRow()); }).toThrow(/UNIQUE|PRIMARY KEY/);
  });

  it("refuses every update and delete of the four tables", () => {
    const db = seeded();
    sealedInsert(db, "sealed_release", release());
    sealedInsert(db, "sealed_release_outcome", outcome());
    sealedInsert(db, "sealed_release_delivery", reportRow());
    sealedInsert(db, "sealed_event", confirm());
    for (const [table, column] of [["sealed_release", "sink"], ["sealed_release_outcome", "outcome"], ["sealed_release_delivery", "delivered_at"], ["sealed_event", "kind"]] as const) {
      expect(() => db.prepare(`UPDATE ${table} SET ${column} = ${column}`).run(), table).toThrow("append-only");
      expect(() => db.prepare(`DELETE FROM ${table}`).run(), table).toThrow("append-only");
    }
  });

  it("binds a request to its scope, operation, version and the served blob in its epoch", () => {
    const db = seeded();
    const cases: [SealedRow, RegExp | string][] = [
      [{ op: "op-zzzzzzzzzzzz" }, "sealed-operation-unknown"],
      [{ ref: "groundnote:sealed/beta/s0001" }, "sealed-not-in-scope"],
      [{ ref: "groundnote:sealed/acme/s0001@2" }, "sealed-not-in-scope"],
      [{ blob_sha256: "f".repeat(64) }, "sealed-blob-mismatch"],
      [{ epoch: 2 }, "sealed-blob-mismatch"],
      [{ sink: "endpoint:X" }, /CHECK/],
      [{ requester_grant: "agent:1" }, /CHECK/],
      [{ expires_at: "2026-11-10T10:00:00Z" }, /CHECK/],
      [{ id: "rel-short" }, /CHECK/],
    ];
    for (const [change, error] of cases) expect(() => { sealedInsert(db, "sealed_release", release(change)); }, JSON.stringify(change)).toThrow(error);
    sealedInsert(db, "sealed_release", release({ ref: REF }));
  });

  it("an outcome: signed exactly for released and denied, bound to the request; expired unsigned", () => {
    const db = seeded();
    sealedInsert(db, "sealed_release", release());
    const cases: [SealedRow, Record<string, unknown>, RegExp | string][] = [
      [{ holder_sig: null }, {}, /CHECK/],
      [{ outcome: "expired" }, { outcome: "expired" }, /CHECK/],
      [{ outcome: "denied" }, { outcome: "denied" }, /CHECK/],
      [{ reason_code: "erfunden" }, { reason: "erfunden" }, /CHECK/],
      [{}, { holder: "h-zzzzzzzz" }, /CHECK/],
      [{}, { op: "op-zzzzzzzzzzzz" }, "sealed-outcome-mismatch"],
      [{}, { ref: "groundnote:sealed/acme/s0001@2" }, "sealed-outcome-mismatch"],
      [{}, { blob_sha256: "f".repeat(64) }, "sealed-outcome-mismatch"],
      [{}, { sink: "caller" }, "sealed-outcome-mismatch"],
      [{ release_id: "rel-zzzzzzzzzzzz" }, { release_id: "rel-zzzzzzzzzzzz" }, "sealed-release-unknown"],
    ];
    for (const [row, statement, error] of cases) expect(() => { sealedInsert(db, "sealed_release_outcome", outcome(row, statement)); }, JSON.stringify([row, statement])).toThrow(error);
    sealedInsert(db, "sealed_release_outcome", outcome({ outcome: "expired", holder_id: null, statement: null, holder_sig: null }));
  });

  it("a report only after released by the same holder; signed only for an endpoint, unsigned only for caller", () => {
    const db = seeded();
    sealedInsert(db, "sealed_release", release());
    expect(() => { sealedInsert(db, "sealed_release_delivery", reportRow()); }).toThrow("sealed-release-not-released");
    sealedInsert(db, "sealed_release_outcome", outcome());
    expect(() => { sealedInsert(db, "sealed_release_delivery", reportRow({ holder_id: "h-zzzzzzzz" }, { holder: "h-zzzzzzzz" })); }).toThrow("sealed-release-not-released");
    expect(() => { sealedInsert(db, "sealed_release_delivery", reportRow({ holder_id: null, statement: null, signature: null })); }).toThrow("sealed-release-sink");
    expect(() => { sealedInsert(db, "sealed_release_delivery", reportRow({}, { op: "op-zzzzzzzzzzzz" })); }).toThrow("sealed-release-sink");
    sealedInsert(db, "sealed_release_delivery", reportRow());

    const caller = "rel-caller000001";
    sealedInsert(db, "sealed_release", release({ id: caller, sink: "caller" }));
    sealedInsert(db, "sealed_release_outcome", outcome({ release_id: caller }, { release_id: caller, sink: "caller" }));
    expect(() => { sealedInsert(db, "sealed_release_delivery", reportRow({ release_id: caller }, { release_id: caller, sink: "caller" })); }).toThrow("sealed-release-sink");
    sealedInsert(db, "sealed_release_delivery", { release_id: caller, holder_id: null, statement: null, signature: null, delivered_at: "2026-11-10T10:02:00Z" });
  });

  it("an event: signed unless a policy confirm, a version exactly for confirm and manual-seal, its blob and scope", () => {
    const db = seeded();
    const cases: [SealedRow, Record<string, unknown>, RegExp | string][] = [
      [{ signature: null }, {}, /CHECK/],
      [{ by: "policy" }, {}, /CHECK/],
      [{ kind: "lock", by: "policy", signature: null }, {}, /CHECK/],
      [{ kind: "lock" }, {}, /CHECK/],
      [{ n: null }, {}, /CHECK/],
      [{}, { n: 2 }, /CHECK/],
      [{}, { at: "2026-11-10T09:00:01Z" }, /CHECK/],
      [{ blob_sha256: "f".repeat(64) }, { blob_sha256: "f".repeat(64) }, "sealed-blob-mismatch"],
      [{}, { scope: "beta" }, "sealed-not-in-scope"],
      [{}, { sid: "s0002" }, "sealed-not-in-scope"],
      [{ by: "SHA256:kurz" }, {}, /CHECK/],
      [{ at: "2026-11-10T09:00:00.0004Z" }, { at: "2026-11-10T09:00:00.0004Z" }, /CHECK/],
      [{ at: "2026-11-10T09:00:00.1Z" }, { at: "2026-11-10T09:00:00.1Z" }, /CHECK/],
    ];
    for (const [row, statement, error] of cases) expect(() => { sealedInsert(db, "sealed_event", confirm(row, statement)); }, JSON.stringify([row, statement])).toThrow(error);
    sealedInsert(db, "sealed_event", confirm());
    sealedInsert(db, "sealed_event", confirm({ at: "2026-11-10T09:00:00.123Z" }, { at: "2026-11-10T09:00:00.123Z" }));
    sealedInsert(db, "sealed_event", confirm({ by: "policy", signature: null }));
    sealedInsert(db, "sealed_event", {
      entry_id: "acme-s0001", n: null, blob_sha256: null, kind: "lock", at: SEALED_AT, by: FINGERPRINT,
      statement: JSON.stringify({ v: 1, instance: "acme", scope: "acme", action: "lock", target: "s0001", at: SEALED_AT }), signature: SIGNATURE, reason_code: null,
    });
    expect(db.prepare("SELECT count(*) AS n FROM sealed_event").get()).toEqual({ n: 4 });
  });

  it("a file at 0050 migrates to 0051 with no gap and keeps its sealed rows", () => {
    const db = openConnection(":memory:", { mustExist: false });
    migrate(db, scopeMigrations.filter((m) => m.version <= 50), (v) => {
      insert(db, "meta", { singleton: 1, scope: "acme", schema_version: v, created_at: NOW.toISOString() });
    });
    expect(schemaVersion(db)).toBe(50);
    addEntity(db, 1, null);
    seedSealed(db);
    seedOperations(db);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'sealed_release'").get()).toBeUndefined();
    migrate(db, scopeMigrations.filter((m) => m.version <= 51), () => {
      throw new Error("meta exists");
    });
    expect(latestVersion(scopeMigrations)).toBeGreaterThanOrEqual(51);
    expect(schemaVersion(db)).toBe(51);
    expect(db.prepare("SELECT version FROM schema_applied WHERE version >= 50 ORDER BY version").all()).toEqual([{ version: 50 }, { version: 51 }]);
    expect(db.prepare("SELECT count(*) AS n FROM sealed_blob").get()).toEqual({ n: 2 });
    sealedInsert(db, "sealed_release", release());
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});
