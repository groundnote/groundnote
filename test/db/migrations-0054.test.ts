import { describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { openConnection } from "../../src/db/connection.js";
import { migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { insert, NOW } from "../support/db.js";
import { addEntity, emptyScope } from "../support/redaction.js";
import { ageBlob, blob, HOLDER, recipientSet, resealMap, resealRun, RUN, sealedInsert, seedSealed, sha256, SIGNATURE, type SealedRow } from "../support/sealed.js";

// Scope migration 0054 `sealed_reseal_run`, `sealed_reseal_run_end`, `sealed_reseal_map` and the guard of `sealed_blob`
// above generation 1 (architecture.md §16.4, §16.19 4j-1). Invented data only.

const OLD = sha256(ageBlob("erfundener Wert"));
const NEXT = ageBlob("erfundener Wert, neu versiegelt");

function seeded(): Db {
  const db = emptyScope();
  addEntity(db, 1, null);
  seedSealed(db);
  sealedInsert(db, "sealed_recipient_set", recipientSet("standard", 2));
  return db;
}

function end(overrides: SealedRow = {}, statement: Record<string, unknown> = {}): SealedRow {
  const signed = { v: 1, instance: "acme", scope: "acme", holder: HOLDER, run: RUN, count: 1, ended_at: "2026-11-10T09:05:00Z", ...statement };
  return { run_id: RUN, count: 1, ended_at: "2026-11-10T09:05:00Z", statement: JSON.stringify(signed), signature: SIGNATURE, received_at: "2026-11-10T09:05:00Z", ...overrides };
}

const RUN2 = resealRun({ epoch: 2 }, { epoch: 2 });

describe("migration 0054 re-seal runs and maps", () => {
  it("takes a run, a map with the next generation and one end; a second end or a second map for one new hash is refused", () => {
    const db = seeded();
    sealedInsert(db, "sealed_reseal_run", RUN2);
    sealedInsert(db, "sealed_reseal_map", resealMap("acme-s0001", 1, OLD, sha256(NEXT)));
    sealedInsert(db, "sealed_blob", blob("acme-s0001", 1, 2, NEXT, { epoch: 2 }));
    expect(() => { sealedInsert(db, "sealed_reseal_map", resealMap("acme-s0001", 1, sha256(NEXT), sha256(NEXT), {}, {})); }).toThrow(/CHECK/);
    // also from another run of the same holder: one map per new hash over every run
    const other = "rs-zyx987wvu654";
    sealedInsert(db, "sealed_reseal_run", resealRun({ id: other, epoch: 2 }, { run: other, epoch: 2 }));
    const toDocument = resealMap("acme-s0002", 1, sha256(ageBlob("erfundenes Dokument")), sha256(NEXT), { run_id: other }, { run: other });
    expect(() => { sealedInsert(db, "sealed_reseal_map", toDocument); }).toThrow(/UNIQUE|PRIMARY KEY/);
    sealedInsert(db, "sealed_reseal_run_end", end());
    expect(() => { sealedInsert(db, "sealed_reseal_run_end", end({ count: 2 }, { count: 2 })); }).toThrow(/UNIQUE|PRIMARY KEY/);
    expect(db.prepare("SELECT gen, epoch, blob_sha256 FROM sealed_blob WHERE entry_id = 'acme-s0001' ORDER BY gen").all()).toEqual([
      { gen: 1, epoch: 1, blob_sha256: OLD },
      { gen: 2, epoch: 2, blob_sha256: sha256(NEXT) },
    ]);
  });

  it("refuses every update and delete of the three tables", () => {
    const db = seeded();
    sealedInsert(db, "sealed_reseal_run", RUN2);
    sealedInsert(db, "sealed_reseal_map", resealMap("acme-s0001", 1, OLD, sha256(NEXT)));
    sealedInsert(db, "sealed_reseal_run_end", end());
    for (const [table, column] of [["sealed_reseal_run", "epoch"], ["sealed_reseal_run_end", "count"], ["sealed_reseal_map", "n"]] as const) {
      expect(() => db.prepare(`UPDATE ${table} SET ${column} = ${column}`).run(), table).toThrow("append-only");
      expect(() => db.prepare(`DELETE FROM ${table}`).run(), table).toThrow("append-only");
    }
  });

  it("refuses a later generation without the map of its run from the generation before it, in the blob's epoch", () => {
    const db = seeded();
    sealedInsert(db, "sealed_reseal_run", RUN2);
    expect(() => { sealedInsert(db, "sealed_blob", blob("acme-s0001", 1, 2, NEXT, { epoch: 2 })); }).toThrow("sealed-reseal-map-missing");
    sealedInsert(db, "sealed_reseal_map", resealMap("acme-s0001", 1, OLD, sha256(NEXT)));
    // the map's run is in epoch 2, so the same blob in epoch 1 has no map
    expect(() => { sealedInsert(db, "sealed_blob", blob("acme-s0001", 1, 2, NEXT, { epoch: 1 })); }).toThrow("sealed-reseal-map-missing");
    const other = ageBlob("erfunden, ohne Map");
    expect(() => { sealedInsert(db, "sealed_blob", blob("acme-s0001", 1, 2, other, { epoch: 2 })); }).toThrow("sealed-reseal-map-missing");
    expect(db.prepare("SELECT count(*) AS n FROM sealed_blob WHERE gen > 1").get()).toEqual({ n: 0 });
    sealedInsert(db, "sealed_blob", blob("acme-s0001", 1, 2, NEXT, { epoch: 2 }));
    // generation 3 needs a map from generation 2, not from generation 1
    const third = ageBlob("erfunden, dritte Generation");
    sealedInsert(db, "sealed_reseal_map", resealMap("acme-s0001", 1, sha256(NEXT), sha256(third)));
    sealedInsert(db, "sealed_blob", blob("acme-s0001", 1, 3, third, { epoch: 2 }));
    expect(db.prepare("SELECT max(gen) AS gen FROM sealed_blob WHERE entry_id = 'acme-s0001'").get()).toEqual({ gen: 3 });
  });

  it("a later generation needs the map from the hash of the generation before it, not from an older one", () => {
    const db = seeded();
    sealedInsert(db, "sealed_reseal_run", RUN2);
    const second = ageBlob("erfunden, Generation X");
    const third = ageBlob("erfunden, Generation Y");
    // both maps from the hash of generation 1, while it is the current blob
    sealedInsert(db, "sealed_reseal_map", resealMap("acme-s0001", 1, OLD, sha256(second)));
    sealedInsert(db, "sealed_reseal_map", resealMap("acme-s0001", 1, OLD, sha256(third)));
    sealedInsert(db, "sealed_blob", blob("acme-s0001", 1, 2, second, { epoch: 2 }));
    expect(() => { sealedInsert(db, "sealed_blob", blob("acme-s0001", 1, 3, third, { epoch: 2 })); }).toThrow("sealed-reseal-map-missing");
    expect(db.prepare("SELECT max(gen) AS gen FROM sealed_blob WHERE entry_id = 'acme-s0001'").get()).toEqual({ gen: 2 });
  });

  it("a map: of the run's holder, while the run is open, from the version's current blob, in its scope", () => {
    const db = seeded();
    sealedInsert(db, "sealed_reseal_run", RUN2);
    const cases: [SealedRow, Record<string, unknown>, RegExp | string][] = [
      [{ run_id: "rs-zzzzzzzzzzzz" }, { run: "rs-zzzzzzzzzzzz" }, "sealed-reseal-map-invalid"],
      [{ holder_id: "h-zzzzzzzz" }, { holder: "h-zzzzzzzz" }, "sealed-reseal-map-invalid"],
      [{ old_sha256: "f".repeat(64) }, { old_sha256: "f".repeat(64) }, "sealed-blob-mismatch"],
      [{}, { scope: "beta" }, "sealed-not-in-scope"],
      [{}, { sid: "s0002" }, "sealed-not-in-scope"],
      [{}, { n: 2 }, /CHECK/],
      [{}, { new_sha256: "e".repeat(64) }, /CHECK/],
      [{ signature: "erfunden" }, {}, /CHECK/],
    ];
    for (const [row, statement, error] of cases) {
      expect(() => { sealedInsert(db, "sealed_reseal_map", resealMap("acme-s0001", 1, OLD, sha256(NEXT), row, statement)); }, JSON.stringify([row, statement])).toThrow(error);
    }
    sealedInsert(db, "sealed_reseal_run_end", end());
    expect(() => { sealedInsert(db, "sealed_reseal_map", resealMap("acme-s0001", 1, OLD, sha256(NEXT))); }).toThrow("sealed-reseal-run-ended");
  });

  it("a run binds its statement, scope and a stored epoch; an end names a run of the same holder", () => {
    const db = seeded();
    const cases: [SealedRow, Record<string, unknown>, RegExp | string][] = [
      [{}, { scope: "beta" }, "sealed-not-in-scope"],
      [{ epoch: 3 }, { epoch: 3 }, "sealed-epoch-unknown"],
      [{}, { set_sha256: "e".repeat(64) }, /CHECK/],
      [{}, { holder: "h-zzzzzzzz" }, /CHECK/],
      [{ id: "rs-kurz" }, { run: "rs-kurz" }, /CHECK/],
      [{ started_at: "2026-13-01T00:00:00Z" }, { started_at: "2026-13-01T00:00:00Z" }, /CHECK/],
    ];
    for (const [row, statement, error] of cases) expect(() => { sealedInsert(db, "sealed_reseal_run", resealRun(row, statement)); }, JSON.stringify([row, statement])).toThrow(error);
    expect(() => { sealedInsert(db, "sealed_reseal_run_end", end()); }).toThrow("sealed-reseal-run-unknown");
    sealedInsert(db, "sealed_reseal_run", resealRun());
    expect(() => { sealedInsert(db, "sealed_reseal_run_end", end({}, { holder: "h-zzzzzzzz" })); }).toThrow("sealed-reseal-run-unknown");
    expect(() => { sealedInsert(db, "sealed_reseal_run_end", end({}, { count: 2 })); }).toThrow(/CHECK/);
    sealedInsert(db, "sealed_reseal_run_end", end());
  });

  it("a file at 0052 migrates to 0054 and keeps its sealed rows", () => {
    const db = openConnection(":memory:", { mustExist: false });
    migrate(db, scopeMigrations.filter((m) => m.version <= 52), (v) => {
      insert(db, "meta", { singleton: 1, scope: "acme", schema_version: v, created_at: NOW.toISOString() });
    });
    addEntity(db, 1, null);
    seedSealed(db);
    // before 0054 a later generation needed no map
    sealedInsert(db, "sealed_blob", blob("acme-s0001", 1, 2, NEXT));
    migrate(db, scopeMigrations.filter((m) => m.version <= 54), () => {
      throw new Error("meta exists");
    });
    expect(schemaVersion(db)).toBe(54);
    expect(db.prepare("SELECT count(*) AS n FROM sealed_blob").get()).toEqual({ n: 3 });
    expect(() => { sealedInsert(db, "sealed_blob", blob("acme-s0001", 1, 3, ageBlob("erfunden, dritte Generation"))); }).toThrow("sealed-reseal-map-missing");
    sealedInsert(db, "sealed_reseal_run", resealRun());
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});
