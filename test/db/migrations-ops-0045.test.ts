import { describe, expect, it } from "vitest";
import { insert } from "../support/db.js";
import { opsInMemory } from "../support/journals.js";

// Ops migration 0045 (sealed_holder_journal), architecture.md §16.18 4i-4a. Invented data only.

const AT = "2026-11-18T10:00:00.000Z";
type Row = Record<string, string | number | null>;
const row = (overrides: Row = {}): Row => ({ holder_id: "h-test0001", state_id: "a".repeat(32), lines: 3, sha256: "3".repeat(64), seq: 1, behind_at: null, updated_at: AT, ...overrides });

function failure(run: () => unknown): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

describe("ops migration 0045: the journal heads of the holders", () => {
  it("never lets a length fall or a last line change at the same length", () => {
    const db = opsInMemory();
    insert(db, "sealed_holder_journal", row());
    expect(failure(() => db.prepare("UPDATE sealed_holder_journal SET lines = 2").run())).toBe("sealed-holder-journal-step-back");
    expect(failure(() => db.prepare(`UPDATE sealed_holder_journal SET sha256 = '${"4".repeat(64)}'`).run())).toBe("sealed-holder-journal-step-back");
    expect(failure(() => db.prepare(`UPDATE sealed_holder_journal SET lines = 4, sha256 = '${"4".repeat(64)}'`).run())).toBeNull();
  });

  it("keeps a mark and the key, and no row goes", () => {
    const db = opsInMemory();
    insert(db, "sealed_holder_journal", row({ behind_at: AT }));
    expect(failure(() => db.prepare("UPDATE sealed_holder_journal SET behind_at = NULL").run())).toBe("sealed-holder-journal-mark");
    expect(failure(() => db.prepare(`UPDATE sealed_holder_journal SET state_id = '${"b".repeat(32)}'`).run())).toBe("sealed-holder-journal-key");
    expect(failure(() => db.prepare("DELETE FROM sealed_holder_journal").run())).toBe("append-only");
  });

  it("checks the form of each column and one row per holder and state_id", () => {
    const db = opsInMemory();
    for (const bad of [{ state_id: "A".repeat(32) }, { lines: -1 }, { lines: 1.5 }, { sha256: "x" }, { seq: 0 }, { behind_at: "yesterday" }, { updated_at: "now" }]) {
      expect(failure(() => insert(db, "sealed_holder_journal", row(bad))), JSON.stringify(bad)).toMatch(/CHECK constraint failed/);
    }
    insert(db, "sealed_holder_journal", row());
    expect(failure(() => insert(db, "sealed_holder_journal", row({ lines: 5 })))).toMatch(/UNIQUE constraint failed/);
  });
});
