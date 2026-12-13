import { describe, expect, it } from "vitest";
import { STANDING_RESULT_TTL_MS, StandingJobs } from "../../src/approval/standing-jobs.js";
import type { Db } from "../../src/db/connection.js";
import { jsonLogger } from "../../src/log.js";
import { StandingRunEnded, type StandingCount, type StandingDryRun } from "../../src/trust/standing-discard.js";

// The standing policy's dry runs of the approval page as jobs, at most one per scope (D498). A controlled run stands in
// for the approval rerun: each call hands out its signal, its `onPage` and the means to end it.

const COUNT: StandingCount = { hits: { duplicate: 2 }, examined: 40, capped: false };
const open = (): Db | undefined => undefined;

interface Run {
  scope: string;
  signal: AbortSignal;
  onPage: (examined: number) => void;
  resolve: (count: StandingCount) => void;
  reject: (error: unknown) => void;
}

function controlled(): { dryRun: StandingDryRun; runs: Run[] } {
  const runs: Run[] = [];
  const dryRun: StandingDryRun = (_open, scope, run) =>
    new Promise((resolve, reject) => {
      runs.push({ scope, signal: run.signal, onPage: run.onPage, resolve, reject });
    });
  return { dryRun, runs };
}

function jobsOf(dryRun: StandingDryRun, clock: { at: number } = { at: Date.parse("2026-12-13T10:00:00Z") }): { jobs: StandingJobs; logs: string[]; clock: { at: number } } {
  const logs: string[] = [];
  const now = (): Date => new Date(clock.at);
  return { jobs: new StandingJobs(dryRun, { now, log: jsonLogger((line) => logs.push(line), now) }), logs, clock };
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("StandingJobs: the standing dry run as a job per scope (D498)", () => {
  it("runs one dry run per scope: a second start attaches, another scope runs its own", async () => {
    const { dryRun, runs } = controlled();
    const { jobs, logs } = jobsOf(dryRun);
    expect(jobs.start("acme", open, "g1")).toBe("started");
    expect(jobs.start("acme", open, "g2")).toBe("attached");
    expect(runs.map((r) => r.scope)).toEqual(["acme"]);
    expect(jobs.start("beta", open, "g1")).toBe("started");
    expect(runs.map((r) => r.scope)).toEqual(["acme", "beta"]);
    runs[0]?.onPage(30);
    expect(jobs.read("acme")).toEqual({ state: "running", started_at: "2026-12-13T10:00:00.000Z", examined: 30 });
    runs[0]?.resolve(COUNT);
    await settle();
    expect(jobs.read("acme")).toMatchObject({ state: "done", count: COUNT, finished_at: "2026-12-13T10:00:00.000Z" });
    // A finished count is the scope's for its lifetime: a start attaches to it and runs nothing.
    expect(jobs.start("acme", open, "g2")).toBe("attached");
    expect(runs).toHaveLength(2);
    expect(logs.map((l) => (JSON.parse(l) as { event: string }).event)).toEqual(["standing-dry-run-started", "standing-dry-run-attached", "standing-dry-run-started", "standing-dry-run-done", "standing-dry-run-attached"]);
  });

  it("ends a failed run with the error's name, never its message, and frees the scope for a new run", async () => {
    const { dryRun, runs } = controlled();
    const { jobs, logs } = jobsOf(dryRun);
    jobs.start("acme", open, "g1");
    runs[0]?.reject(new RangeError("anna@example.org said no"));
    await settle();
    expect(jobs.read("acme")).toMatchObject({ state: "failed", code: "RangeError" });
    expect(logs.join("")).not.toContain("anna@example.org");
    expect(logs.at(-1)).toContain('"event":"standing-dry-run-failed"');
    expect(jobs.start("acme", open, "g1")).toBe("started");
    expect(runs).toHaveLength(2);
    runs[1]?.reject(new StandingRunEnded("scope-closed"));
    await settle();
    expect(jobs.read("acme")).toMatchObject({ state: "failed", code: "scope-closed" });
  });

  it("drops a run that ended on an active policy: the page has no count to show", async () => {
    const { dryRun, runs } = controlled();
    const { jobs } = jobsOf(dryRun);
    jobs.start("acme", open, "g1");
    runs[0]?.reject(new StandingRunEnded("already-active"));
    await settle();
    expect(jobs.read("acme")).toEqual({ state: "none" });
  });

  it("keeps a finished count for its lifetime after the end only", async () => {
    const { dryRun, runs } = controlled();
    const { jobs, clock } = jobsOf(dryRun);
    jobs.start("acme", open, "g1");
    clock.at += 60_000;
    runs[0]?.resolve(COUNT);
    await settle();
    clock.at += STANDING_RESULT_TTL_MS - 1;
    expect(jobs.read("acme").state).toBe("done");
    clock.at += 1;
    expect(jobs.read("acme")).toEqual({ state: "none" });
    expect(jobs.start("acme", open, "g1")).toBe("started");
  });

  it("forgets a scope's count and stops its running run, whose late end changes nothing", async () => {
    const { dryRun, runs } = controlled();
    const { jobs } = jobsOf(dryRun);
    jobs.start("acme", open, "g1");
    jobs.forget("acme");
    expect(runs[0]?.signal.aborted).toBe(true);
    expect(jobs.read("acme")).toEqual({ state: "none" });
    runs[0]?.resolve(COUNT);
    await settle();
    expect(jobs.read("acme")).toEqual({ state: "none" });
  });

  it("stops every run on close and waits for the page that is running; a start after it runs no page", async () => {
    const { dryRun, runs } = controlled();
    const { jobs } = jobsOf(dryRun);
    jobs.start("acme", open, "g1");
    let stopped = false;
    const stop = jobs.stop().then(() => {
      stopped = true;
    });
    expect(runs[0]?.signal.aborted).toBe(true);
    await settle();
    expect(stopped).toBe(false);
    runs[0]?.reject(runs[0].signal.reason);
    await stop;
    expect(jobs.read("acme")).toEqual({ state: "none" });
    jobs.start("acme", open, "g1");
    expect(runs[1]?.signal.aborted).toBe(true);
  });
});
