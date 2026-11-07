import { afterEach, describe, expect, it } from "vitest";
import { HARD_QUALITY_METRICS } from "../../../src/contracts/ports.js";
import type { Db } from "../../../src/db/connection.js";
import type { QualityGate } from "../../../src/quality/gate.js";
import type { MetricVerdict } from "../../../src/quality/tally.js";
import { qualityGatePortContract } from "../../fixtures/contracts/conformance.js";
import { gateDb } from "./support.js";

const open: Db[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

function fresh(): QualityGate {
  const { db, gate } = gateDb();
  open.push(db);
  return gate;
}

const AT = "2026-11-07T03:30:00.000Z";
const HARD = [...HARD_QUALITY_METRICS];
const verdict = (over: Partial<MetricVerdict> & Pick<MetricVerdict, "metric" | "status">): MetricVerdict => ({
  numerator: 1,
  denominator: 2,
  kinds: [],
  partial: false,
  byKind: [],
  ...over,
});
const run = (verdicts: MetricVerdict[], fingerprint: string | null = null) => ({ scope: "acme", fingerprint, cases: 3, startedAt: AT, finishedAt: AT, verdicts, reported: [] });

qualityGatePortContract(() => fresh());

describe("QualityGate over ops.sqlite", () => {
  it("blocks the kinds a red metric names and pauses proactive hints for search metrics", () => {
    const gate = fresh();
    gate.commit(run([verdict({ metric: "capture_precision", status: "red", kinds: ["fact"] }), verdict({ metric: "hit_at_5_conversation", status: "red" })]));
    expect(gate.isBlocked("acme", "fact")).toBe(true);
    expect(gate.isBlocked("acme", "rule")).toBe(false);
    expect(gate.proactivePaused("acme")).toBe(true);
    expect(gate.adoptionPaused("acme")).toBe(false);
    expect(gate.red("acme")).toEqual(["capture_precision", "hit_at_5_conversation"]);
  });

  it("holds every kind while a hard metric is red, without naming a kind", () => {
    const gate = fresh();
    expect(gate.commit(run([verdict({ metric: "superseded_in_top_5", status: "red" })]))).toBe("red");
    expect(gate.adoptionPaused("acme")).toBe(true);
    expect(gate.isBlocked("acme", "rule")).toBe(true);
    expect(gate.isBlocked("acme", "event")).toBe(true);
  });

  it("lifts only what a run measured green: an unmeasured red stays and the run is not green", () => {
    const gate = fresh();
    gate.commit(run([verdict({ metric: "capture_precision", status: "red", kinds: ["fact"] })]));
    const outcome = gate.commit(run([verdict({ metric: "capture_precision", status: "unmeasured", denominator: 0 }), verdict({ metric: "hit_at_5_conversation", status: "green" })]));
    expect(outcome).toBe("incomplete");
    expect(gate.isBlocked("acme", "fact")).toBe(true);
    expect(gate.commit(run([verdict({ metric: "capture_precision", status: "green" })]))).toBe("incomplete");
    expect(gate.red("acme")).toEqual([]);
    expect(gate.commit(run([...HARD.map((metric) => verdict({ metric, status: "green" })), verdict({ metric: "capture_precision", status: "green" })]))).toBe("green");
  });

  it("is never green while a hard metric is unmeasured, so a run without capture cases releases no profile", () => {
    const gate = fresh();
    const a = "a".repeat(64);
    expect(gate.commit(run([verdict({ metric: "superseded_in_top_5", status: "green" }), verdict({ metric: "hit_at_5_conversation", status: "green" })], a))).toBe("incomplete");
    expect(gate.greenFor("acme", a)).toBe(false);
  });

  it("lifts nothing with a partial run: a kind it could not measure stays blocked", () => {
    const gate = fresh();
    gate.commit(run([verdict({ metric: "capture_precision", status: "red", kinds: ["fact", "resolution"] })]));
    gate.commit(run([verdict({ metric: "capture_precision", status: "red", kinds: ["resolution"], partial: true })]));
    expect([gate.isBlocked("acme", "fact"), gate.isBlocked("acme", "resolution")]).toEqual([true, true]);
    gate.commit(run([verdict({ metric: "capture_precision", status: "unmeasured", partial: true })]));
    expect(gate.isBlocked("acme", "fact")).toBe(true);
  });

  it("goes live only with a green run of the same fingerprint", () => {
    const gate = fresh();
    const a = "a".repeat(64);
    const b = "b".repeat(64);
    gate.commit(run([...HARD.map((metric) => verdict({ metric, status: "green" }))], a));
    gate.commit(run([verdict({ metric: "hit_at_5_conversation", status: "red" })], b));
    expect([gate.greenFor("acme", a), gate.greenFor("acme", b), gate.greenFor("beta", a)]).toEqual([true, false, false]);
  });

  it("keeps runs and metrics append-only and refuses a text where a metric name belongs", () => {
    const { db, gate } = gateDb();
    open.push(db);
    const byKind = [{ kind: "fact" as const, numerator: 1, denominator: 2 }, { kind: "rule" as const, numerator: 0, denominator: 2 }];
    gate.commit(run([verdict({ metric: "capture_precision", status: "red", kinds: ["fact"], byKind })]));
    expect(db.prepare("SELECT metric, kind, status, numerator, denominator FROM quality_metric").all()).toEqual([
      { metric: "capture_precision", kind: "", status: "red", numerator: 1, denominator: 2 },
      { metric: "capture_precision", kind: "fact", status: "red", numerator: 1, denominator: 2 },
      { metric: "capture_precision", kind: "rule", status: "green", numerator: 0, denominator: 2 },
    ]);
    expect(() => db.prepare("DELETE FROM quality_run").run()).toThrow(/append-only/);
    expect(() => db.prepare("UPDATE quality_metric SET numerator = 9").run()).toThrow(/append-only/);
    expect(() => db.prepare("INSERT INTO quality_metric (run_id, metric, status, numerator, denominator) VALUES (1, 'Bernd sagt zu', 'red', 0, 1)").run()).toThrow(/CHECK/);
  });
});
