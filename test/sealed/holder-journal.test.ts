import { describe, expect, it } from "vitest";
import { jsonLogger } from "../../src/log.js";
import { HolderJournals } from "../../src/sealed/holder-journal.js";
import type { JournalHead } from "../../src/sealed/statements.js";
import { opsInMemory } from "../support/journals.js";

// The host's check of a holder's journal head (architecture.md §16.18 4i-4a, S1/R1, S7, R9, R11). Invented ids and hashes.

const H1 = "h-test0001";
const H2 = "h-test0002";
const ZERO = "0".repeat(64);
const [L1, L2, L3, L4] = ["1", "2", "3", "4"].map((c) => c.repeat(64)) as [string, string, string, string];
const NOW = new Date("2026-11-18T10:00:00.000Z");

const head = (lines: number, sha256: string, prev: string, state = "a"): JournalHead => ({ state_id: state.repeat(32), journal_lines: lines, journal_sha256: sha256, journal_prev: prev });

function rig() {
  const db = opsInMemory();
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const log = jsonLogger((line) => {
    const { event, ...fields } = JSON.parse(line) as { event: string } & Record<string, unknown>;
    logs.push({ event, fields });
  });
  const journals = new HolderJournals(db, log);
  const stored = () => db.prepare("SELECT holder_id, state_id, lines, sha256, behind_at IS NOT NULL AS behind FROM sealed_holder_journal ORDER BY holder_id, seq").all();
  const alarms = (event: string) => logs.filter((entry) => entry.event === event);
  return { db, journals, log, stored, alarms };
}

describe("HolderJournals.check (16.18 4i-4a)", () => {
  it("takes the first head of a holder and state_id, also an empty journal", () => {
    const r = rig();
    expect(r.journals.check(H1, head(0, ZERO, ZERO), NOW)).toBe("ok");
    expect(r.stored()).toEqual([{ holder_id: H1, state_id: "a".repeat(32), lines: 0, sha256: ZERO, behind: 0 }]);
    expect(r.alarms("sealed-holder-state-changed")).toEqual([]);
  });

  it("refuses fewer lines than stored, and as many with another last line (S1/R1)", () => {
    const fewer = rig();
    fewer.journals.check(H1, head(3, L3, L2), NOW);
    expect(fewer.journals.check(H1, head(2, L2, L1), NOW)).toBe("behind");
    const emptied = rig();
    emptied.journals.check(H1, head(3, L3, L2), NOW);
    expect(emptied.journals.check(H1, head(0, ZERO, ZERO), NOW)).toBe("behind");
    const changed = rig();
    changed.journals.check(H1, head(3, L3, L2), NOW);
    expect(changed.journals.check(H1, head(3, L4, L2), NOW)).toBe("behind");
    expect(changed.alarms("sealed-holder-journal-behind")).toEqual([{ event: "sealed-holder-journal-behind", fields: expect.objectContaining({ holder: H1, state_id: "a".repeat(32), stored_lines: 3, lines: 3 }) as unknown }]);
  });

  it("takes the same head again without a change", () => {
    const r = rig();
    r.journals.check(H1, head(3, L3, L2), NOW);
    expect(r.journals.check(H1, head(3, L3, L2), NOW)).toBe("ok");
    expect(r.stored()).toEqual([{ holder_id: H1, state_id: "a".repeat(32), lines: 3, sha256: L3, behind: 0 }]);
  });

  it("at one line more checks prev against the stored last line (R11); further on it cannot and takes the head", () => {
    const wrong = rig();
    wrong.journals.check(H1, head(3, L3, L2), NOW);
    expect(wrong.journals.check(H1, head(4, L4, L1), NOW)).toBe("behind");
    const right = rig();
    right.journals.check(H1, head(3, L3, L2), NOW);
    expect(right.journals.check(H1, head(4, L4, L3), NOW)).toBe("ok");
    expect(right.stored()).toEqual([{ holder_id: H1, state_id: "a".repeat(32), lines: 4, sha256: L4, behind: 0 }]);
    const far = rig();
    far.journals.check(H1, head(3, L3, L2), NOW);
    expect(far.journals.check(H1, head(5, L1, L1), NOW)).toBe("ok");
    expect(far.stored()).toEqual([{ holder_id: H1, state_id: "a".repeat(32), lines: 5, sha256: L1, behind: 0 }]);
  });

  it("keeps a step back marked: every later head of that state_id is behind, the alarm raised once (d5)", () => {
    const r = rig();
    r.journals.check(H1, head(3, L3, L2), NOW);
    expect(r.journals.check(H1, head(2, L2, L1), NOW)).toBe("behind");
    expect(r.journals.check(H1, head(3, L3, L2), NOW)).toBe("behind");
    expect(r.journals.check(H1, head(9, L1, L1), NOW)).toBe("behind");
    expect(r.alarms("sealed-holder-journal-behind")).toHaveLength(1);
    expect(r.stored()).toEqual([{ holder_id: H1, state_id: "a".repeat(32), lines: 3, sha256: L3, behind: 1 }]);
  });

  it("a new state_id starts anew, and every change of it raises an alarm, also back to an older one (R9)", () => {
    const r = rig();
    r.journals.check(H1, head(3, L3, L2), NOW);
    r.journals.check(H1, head(2, L2, L1), NOW);
    expect(r.journals.check(H1, head(0, ZERO, ZERO, "b"), NOW)).toBe("ok");
    expect(r.journals.check(H1, head(0, ZERO, ZERO, "b"), NOW)).toBe("ok");
    expect(r.alarms("sealed-holder-state-changed")).toEqual([{ event: "sealed-holder-state-changed", fields: expect.objectContaining({ holder: H1, from: "a".repeat(32), to: "b".repeat(32) }) as unknown }]);
    expect(r.journals.check(H1, head(3, L3, L2, "a"), NOW)).toBe("behind");
    expect(r.alarms("sealed-holder-state-changed")).toHaveLength(2);
  });

  it("keeps heads per holder: another holder's head is no step back", () => {
    const r = rig();
    r.journals.check(H1, head(3, L3, L2), NOW);
    expect(r.journals.check(H2, head(1, L1, ZERO), NOW)).toBe("ok");
    expect(r.alarms("sealed-holder-state-changed")).toEqual([]);
  });

  it("holds over a restart of the host: the head lies in the ops file", () => {
    const r = rig();
    r.journals.check(H1, head(3, L3, L2), NOW);
    const again = new HolderJournals(r.db, r.log);
    expect(again.check(H1, head(2, L2, L1), NOW)).toBe("behind");
    expect(new HolderJournals(r.db, r.log).check(H1, head(3, L3, L2), NOW)).toBe("behind");
  });
});
