import { describe, expect, it } from "vitest";
import { insert } from "../support/db.js";
import { opsInMemory } from "../support/journals.js";

// Ops migration 0045 (sealed_holder_journal), architecture.md §16.18 4i-4a. Invented data only.

const AT = "2026-11-18T10:00:00.000Z";
type Row = Record<string, string | number | null>;
const row = (overrides: Row = {}): Row => ({
  holder_id: "h-test0001", state_id: "a".repeat(32), outcome_lines: 3, outcome_sha256: "3".repeat(64), channel_lines: 5, channel_sha256: "5".repeat(64), seq: 1, behind_at: null, updated_at: AT, ...overrides,
});

function failure(run: () => unknown): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

describe("ops migration 0045: the journal heads of the holders", () => {
  it("never lets either head fall, empty or change its last line at the same length", () => {
    const db = opsInMemory();
    insert(db, "sealed_holder_journal", row());
    for (const kind of ["outcome", "channel"]) {
      expect(failure(() => db.prepare(`UPDATE sealed_holder_journal SET ${kind}_lines = 2`).run()), kind).toBe("sealed-holder-journal-step-back");
      expect(failure(() => db.prepare(`UPDATE sealed_holder_journal SET ${kind}_sha256 = '${"4".repeat(64)}'`).run()), kind).toBe("sealed-holder-journal-step-back");
      expect(failure(() => db.prepare(`UPDATE sealed_holder_journal SET ${kind}_lines = NULL, ${kind}_sha256 = NULL`).run()), kind).toBe("sealed-holder-journal-step-back");
      expect(failure(() => db.prepare(`UPDATE sealed_holder_journal SET ${kind}_lines = 9, ${kind}_sha256 = '${"9".repeat(64)}'`).run()), kind).toBeNull();
    }
  });

  it("keeps a mark and the key, and no row goes", () => {
    const db = opsInMemory();
    insert(db, "sealed_holder_journal", row({ behind_at: AT }));
    expect(failure(() => db.prepare("UPDATE sealed_holder_journal SET behind_at = NULL").run())).toBe("sealed-holder-journal-mark");
    expect(failure(() => db.prepare(`UPDATE sealed_holder_journal SET state_id = '${"b".repeat(32)}'`).run())).toBe("sealed-holder-journal-key");
    expect(failure(() => db.prepare("DELETE FROM sealed_holder_journal").run())).toBe("append-only");
  });

  it("checks the form of each column, a head whole or absent, at least one head, and one row per holder and state_id", () => {
    const db = opsInMemory();
    const bad: Row[] = [
      { state_id: "A".repeat(32) }, { outcome_lines: -1 }, { channel_lines: 1.5 }, { outcome_sha256: "x" }, { seq: 0 }, { behind_at: "yesterday" }, { updated_at: "now" },
      { outcome_sha256: null }, { channel_lines: null }, { outcome_lines: null, outcome_sha256: null, channel_lines: null, channel_sha256: null },
    ];
    for (const fields of bad) {
      expect(failure(() => insert(db, "sealed_holder_journal", row(fields))), JSON.stringify(fields)).toMatch(/CHECK constraint failed/);
    }
    insert(db, "sealed_holder_journal", row({ outcome_lines: null, outcome_sha256: null }));
    expect(failure(() => insert(db, "sealed_holder_journal", row()))).toMatch(/UNIQUE constraint failed/);
  });
});
