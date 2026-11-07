import { describe, expect, it } from "vitest";
import { FakeQualityGate } from "../../../src/contracts/fakes/index.js";
import { qualityFinding, qualityOf } from "../../../src/quality/status.js";

const NOW = new Date("2026-11-07T08:00:00.000Z");

describe("what status and doctor show of the gate", () => {
  it("names per scope what is red and what it holds, only for the scopes asked", () => {
    const gate = new FakeQualityGate();
    gate.block("acme", "commitment", "capture_recall_commitments");
    gate.pauseProactive("beta", "false_alarms_proactive");
    expect(qualityOf(gate, ["acme"])).toEqual([{ scope: "acme", red: ["capture_recall_commitments"], adoption_paused: true, proactive_paused: false }]);
    expect(qualityOf(gate, ["beta"])).toEqual([{ scope: "beta", red: ["false_alarms_proactive"], adoption_paused: false, proactive_paused: true }]);
  });

  it("fails on red, warns on a stale or incomplete run, skips before the first run", () => {
    const last = (outcome: string, hoursAgo: number) => ({ outcome, finishedAt: new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString() });
    expect(qualityFinding({ now: NOW, maxHours: 26, scopes: [{ scope: "acme", red: ["superseded_in_top_5"], last: last("red", 1) }] })).toMatchObject({
      status: "fail",
      message: "acme: superseded_in_top_5",
    });
    expect(qualityFinding({ now: NOW, maxHours: 26, scopes: [{ scope: "acme", red: [], last: last("green", 30) }] }).status).toBe("warn");
    expect(qualityFinding({ now: NOW, maxHours: 26, scopes: [{ scope: "acme", red: [], last: last("incomplete", 1) }] }).status).toBe("warn");
    expect(qualityFinding({ now: NOW, maxHours: 26, scopes: [{ scope: "acme", red: [], last: null }] }).status).toBe("skip");
    expect(qualityFinding({ now: NOW, maxHours: 26, scopes: [{ scope: "acme", red: [], last: last("green", 2) }] }).status).toBe("ok");
  });
});
