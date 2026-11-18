import { describe, expect, it } from "vitest";
import { jsonLogger } from "../../src/log.js";
import { HolderJournals, type HeadSource } from "../../src/sealed/holder-journal.js";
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
  const check = (holder: string, h: JournalHead, source: HeadSource = "channel") => journals.check(holder, h, source, NOW);
  const stored = () =>
    db.prepare("SELECT holder_id, state_id, outcome_lines, outcome_sha256, channel_lines, channel_sha256, behind_at IS NOT NULL AS behind FROM sealed_holder_journal ORDER BY holder_id, seq").all();
  const alarms = (event: string) => logs.filter((entry) => entry.event === event);
  return { db, journals, log, check, stored, alarms };
}

const row = (fields: Record<string, unknown>) => ({ holder_id: H1, state_id: "a".repeat(32), outcome_lines: null, outcome_sha256: null, channel_lines: null, channel_sha256: null, behind: 0, ...fields });

describe("HolderJournals.check (16.18 4i-4a)", () => {
  it("takes the first head of a holder and state_id, also an empty journal, in the level of its source", () => {
    const r = rig();
    expect(r.check(H1, head(0, ZERO, ZERO))).toBe("ok");
    expect(r.check(H1, head(2, L2, L1), "outcome")).toBe("ok");
    expect(r.stored()).toEqual([row({ outcome_lines: 2, outcome_sha256: L2, channel_lines: 0, channel_sha256: ZERO })]);
    expect(r.alarms("sealed-holder-state-changed")).toEqual([]);
  });

  it("refuses fewer lines than stored, and as many with another last line (S1/R1)", () => {
    for (const source of ["channel", "outcome"] as const) {
      const fewer = rig();
      fewer.check(H1, head(3, L3, L2), source);
      expect(fewer.check(H1, head(2, L2, L1), source), source).toBe("behind");
      const emptied = rig();
      emptied.check(H1, head(3, L3, L2), source);
      expect(emptied.check(H1, head(0, ZERO, ZERO), source), source).toBe("behind");
      const changed = rig();
      changed.check(H1, head(3, L3, L2), source);
      expect(changed.check(H1, head(3, L4, L2), source), source).toBe("behind");
      expect(changed.alarms("sealed-holder-journal-behind"), source).toEqual([{ event: "sealed-holder-journal-behind", fields: expect.objectContaining({ holder: H1, state_id: "a".repeat(32), source, lines: 3 }) as unknown }]);
    }
  });

  it("takes the same head again without a change", () => {
    const r = rig();
    r.check(H1, head(3, L3, L2));
    expect(r.check(H1, head(3, L3, L2))).toBe("ok");
    expect(r.stored()).toEqual([row({ channel_lines: 3, channel_sha256: L3 })]);
  });

  it("at one line more checks prev against the stored last line (R11); further on it cannot and takes the head", () => {
    const wrong = rig();
    wrong.check(H1, head(3, L3, L2));
    expect(wrong.check(H1, head(4, L4, L1))).toBe("behind");
    const right = rig();
    right.check(H1, head(3, L3, L2));
    expect(right.check(H1, head(4, L4, L3))).toBe("ok");
    expect(right.stored()).toEqual([row({ channel_lines: 4, channel_sha256: L4 })]);
    const far = rig();
    far.check(H1, head(3, L3, L2));
    expect(far.check(H1, head(5, L1, L1))).toBe("ok");
    expect(far.stored()).toEqual([row({ channel_lines: 5, channel_sha256: L1 })]);
  });

  it("checks an outcome against the outcomes' head only: one from the spool below a later poll passes (R1 of the review)", () => {
    const r = rig();
    expect(r.check(H1, head(1, L1, ZERO), "outcome")).toBe("ok");
    expect(r.check(H1, head(4, L4, L3))).toBe("ok");
    expect(r.check(H1, head(2, L2, L1), "outcome")).toBe("ok");
    expect(r.stored()).toEqual([row({ outcome_lines: 2, outcome_sha256: L2, channel_lines: 4, channel_sha256: L4 })]);
    expect(r.check(H1, head(1, L1, ZERO), "outcome")).toBe("behind");
  });

  it("checks a hello or poll against the greater of both heads", () => {
    const belowOutcome = rig();
    belowOutcome.check(H1, head(2, L2, L1));
    belowOutcome.check(H1, head(4, L4, L3), "outcome");
    expect(belowOutcome.check(H1, head(3, L3, L2))).toBe("behind");
    const prevOfOutcome = rig();
    prevOfOutcome.check(H1, head(2, L2, L1));
    prevOfOutcome.check(H1, head(4, L4, L3), "outcome");
    expect(prevOfOutcome.check(H1, head(5, L1, L2))).toBe("behind");
    const ahead = rig();
    ahead.check(H1, head(2, L2, L1));
    ahead.check(H1, head(4, L4, L3), "outcome");
    expect(ahead.check(H1, head(5, L1, L4))).toBe("ok");
  });

  it("keeps a step back marked: every later head of that state_id is behind, the alarm raised once (d5)", () => {
    const r = rig();
    r.check(H1, head(3, L3, L2));
    expect(r.check(H1, head(2, L2, L1))).toBe("behind");
    expect(r.check(H1, head(3, L3, L2))).toBe("behind");
    expect(r.check(H1, head(9, L1, L1), "outcome")).toBe("behind");
    expect(r.alarms("sealed-holder-journal-behind")).toHaveLength(1);
    expect(r.stored()).toEqual([row({ channel_lines: 3, channel_sha256: L3, behind: 1 })]);
  });

  it("a new state_id starts anew; every change of it raises an alarm, and an earlier one is behind (R9, S1 of the review)", () => {
    const r = rig();
    r.check(H1, head(3, L3, L2));
    expect(r.check(H1, head(0, ZERO, ZERO, "b"))).toBe("ok");
    expect(r.check(H1, head(0, ZERO, ZERO, "b"))).toBe("ok");
    expect(r.alarms("sealed-holder-state-changed")).toEqual([{ event: "sealed-holder-state-changed", fields: expect.objectContaining({ holder: H1, from: "a".repeat(32), to: "b".repeat(32) }) as unknown }]);
    expect(r.check(H1, head(4, L4, L3, "a"))).toBe("behind");
    expect(r.alarms("sealed-holder-state-changed")).toHaveLength(2);
    expect(r.alarms("sealed-holder-journal-behind")).toHaveLength(1);
    expect(r.check(H1, head(5, L1, L4, "a"), "outcome")).toBe("behind");
  });

  it("keeps heads per holder: another holder's head is no step back", () => {
    const r = rig();
    r.check(H1, head(3, L3, L2));
    expect(r.check(H2, head(1, L1, ZERO))).toBe("ok");
    expect(r.alarms("sealed-holder-state-changed")).toEqual([]);
  });

  it("a return to an earlier state_id marks only that one: the newest stays current (R8 of the second review)", () => {
    const r = rig();
    expect(r.check(H1, head(0, ZERO, ZERO, "a"))).toBe("ok");
    expect(r.check(H1, head(0, ZERO, ZERO, "b"))).toBe("ok");
    expect(r.check(H1, head(1, L1, ZERO, "a"), "outcome")).toBe("behind");
    expect(r.check(H1, head(0, ZERO, ZERO, "b"))).toBe("ok");
    expect(r.check(H1, head(1, L1, ZERO, "b"))).toBe("ok");
    expect(r.alarms("sealed-holder-journal-behind")).toHaveLength(1);
  });

  it("checks an outcome at least as long as the channel's head against it too (S2 of the second security review)", () => {
    const wrongPrev = rig();
    wrongPrev.check(H1, head(5, L1, L4));
    expect(wrongPrev.check(H1, head(6, L2, L3), "outcome")).toBe("behind");
    const otherHash = rig();
    otherHash.check(H1, head(5, L1, L4));
    expect(otherHash.check(H1, head(5, L2, L4), "outcome")).toBe("behind");
    const right = rig();
    right.check(H1, head(5, L1, L4));
    expect(right.check(H1, head(6, L2, L1), "outcome")).toBe("ok");
    expect(right.check(H1, head(4, L4, L3), "outcome")).toBe("behind");
  });

  it("holds over a restart of the host: the heads lie in the ops file", () => {
    const r = rig();
    r.check(H1, head(3, L3, L2));
    expect(new HolderJournals(r.db, r.log).check(H1, head(2, L2, L1), "channel", NOW)).toBe("behind");
    expect(new HolderJournals(r.db, r.log).check(H1, head(3, L3, L2), "channel", NOW)).toBe("behind");
  });
});
