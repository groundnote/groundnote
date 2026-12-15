import { describe, expect, it } from "vitest";
import { STANDING_RESULT_TTL_MS, StandingJobs } from "../../src/approval/standing-jobs.js";
import type { Db } from "../../src/db/connection.js";
import { ScopeLockedError } from "../../src/db/scope-store.js";
import { jsonLogger } from "../../src/log.js";
import { StandingRunEnded, type StandingCount, type StandingDryRun } from "../../src/trust/standing-discard.js";

// The standing policy's dry runs of the approval page as jobs, at most one per scope (D498). A controlled run stands in
// for the approval rerun: each call hands out its signal, its `onPage` and the means to end it.

const COUNT: StandingCount = { hits: { duplicate: 2 }, examined: 40, capped: false };
const open = (): Db | undefined => undefined;

interface Run {
  scope: string;
  signal: AbortSignal;
  onPage: (examined: number, of: number) => void;
  resolve: (count: StandingCount) => void;
  reject: (error: unknown) => void;
}

function controlled(): { dryRun: StandingDryRun; runs: Run[] } {
  const runs: Run[] = [];
  const dryRun: StandingDryRun = (_open, _path, scope, run) =>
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
    expect(jobs.start("acme", open, "/data/scopes/acme.sqlite", "g1")).toBe("started");
    expect(jobs.start("acme", open, "/data/scopes/acme.sqlite", "g2")).toBe("attached");
    expect(runs.map((r) => r.scope)).toEqual(["acme"]);
    expect(jobs.start("beta", open, "/data/scopes/beta.sqlite", "g1")).toBe("started");
    expect(runs.map((r) => r.scope)).toEqual(["acme", "beta"]);
    expect(jobs.read("acme")).toEqual({ state: "running", started_at: "2026-12-13T10:00:00.000Z", examined: 0, of: null });
    runs[0]?.onPage(30, 40);
    expect(jobs.read("acme")).toEqual({ state: "running", started_at: "2026-12-13T10:00:00.000Z", examined: 30, of: 40 });
    runs[0]?.resolve(COUNT);
    await settle();
    expect(jobs.read("acme")).toMatchObject({ state: "done", count: COUNT, finished_at: "2026-12-13T10:00:00.000Z" });
    // A finished count is the scope's for its lifetime: a start attaches to it and runs nothing.
    expect(jobs.start("acme", open, "/data/scopes/acme.sqlite", "g2")).toBe("attached");
    expect(runs).toHaveLength(2);
    expect(logs.map((l) => (JSON.parse(l) as { event: string }).event)).toEqual(["standing-dry-run-started", "standing-dry-run-attached", "standing-dry-run-started", "standing-dry-run-done", "standing-dry-run-attached"]);
  });

  it("ends a failed run with a code of a fixed set, the error's name in the log only, and frees the scope for a new run", async () => {
    const { dryRun, runs } = controlled();
    const { jobs, logs } = jobsOf(dryRun);
    jobs.start("acme", open, "/data/scopes/acme.sqlite", "g1");
    runs[0]?.reject(new RangeError("anna@example.org said no"));
    await settle();
    expect(jobs.read("acme")).toMatchObject({ state: "failed", code: "internal" });
    expect(logs.join("")).not.toContain("anna@example.org");
    expect(JSON.parse(logs.at(-1) ?? "{}")).toMatchObject({ event: "standing-dry-run-failed", scope: "acme", code: "internal", name: "RangeError" });
    expect(jobs.start("acme", open, "/data/scopes/acme.sqlite", "g1")).toBe("started");
    expect(runs).toHaveLength(2);
    runs[1]?.reject(new StandingRunEnded("scope-closed"));
    await settle();
    expect(jobs.read("acme")).toMatchObject({ state: "failed", code: "scope-closed" });
    jobs.start("acme", open, "/data/scopes/acme.sqlite", "g1");
    runs[2]?.reject(new ScopeLockedError("acme", "schema-gap"));
    await settle();
    expect(jobs.read("acme")).toMatchObject({ state: "failed", code: "scope-locked" });
  });

  it("drops a run that ended on an active policy: the page has no count to show", async () => {
    const { dryRun, runs } = controlled();
    const { jobs } = jobsOf(dryRun);
    jobs.start("acme", open, "/data/scopes/acme.sqlite", "g1");
    runs[0]?.reject(new StandingRunEnded("already-active"));
    await settle();
    expect(jobs.read("acme")).toEqual({ state: "none" });
  });

  it("keeps a finished count for its lifetime after the end only", async () => {
    const { dryRun, runs } = controlled();
    const { jobs, clock } = jobsOf(dryRun);
    jobs.start("acme", open, "/data/scopes/acme.sqlite", "g1");
    clock.at += 60_000;
    runs[0]?.resolve(COUNT);
    await settle();
    clock.at += STANDING_RESULT_TTL_MS - 1;
    expect(jobs.read("acme").state).toBe("done");
    clock.at += 1;
    expect(jobs.read("acme")).toEqual({ state: "none" });
    expect(jobs.start("acme", open, "/data/scopes/acme.sqlite", "g1")).toBe("started");
  });

  it("forgets a scope's count and stops its running run, whose late end changes nothing", async () => {
    const { dryRun, runs } = controlled();
    const { jobs } = jobsOf(dryRun);
    jobs.start("acme", open, "/data/scopes/acme.sqlite", "g1");
    jobs.forget("acme");
    expect(runs[0]?.signal.aborted).toBe(true);
    expect(jobs.read("acme")).toEqual({ state: "none" });
    runs[0]?.resolve(COUNT);
    await settle();
    expect(jobs.read("acme")).toEqual({ state: "none" });
  });

  it("keeps a new run after forget when the forgotten one ends late (review R4 of #577)", async () => {
    const { dryRun, runs } = controlled();
    const { jobs } = jobsOf(dryRun);
    jobs.start("acme", open, "/data/scopes/acme.sqlite", "g1");
    jobs.forget("acme");
    expect(jobs.start("acme", open, "/data/scopes/acme.sqlite", "g2")).toBe("started");
    // The new run waits for the forgotten one, so the scope never has two copies at once (security review S2 of D499).
    await settle();
    expect(runs).toHaveLength(1);
    runs[0]?.reject(runs[0].signal.reason);
    await settle();
    expect(runs).toHaveLength(2);
    expect(jobs.read("acme").state).toBe("running");
    runs[1]?.resolve(COUNT);
    await settle();
    expect(jobs.read("acme")).toMatchObject({ state: "done", count: COUNT });
  });

  // A redaction's erased text may still lie in a run's copy, of its scope or of another it scrubs (D499, security review).
  it("after a redaction stops the runs of every scope and settles only once each ended; a new start still runs", async () => {
    const { dryRun, runs } = controlled();
    const { jobs } = jobsOf(dryRun);
    jobs.start("acme", open, "/data/scopes/acme.sqlite", "g1");
    jobs.start("beta", open, "/data/scopes/beta.sqlite", "g1");
    let ended = false;
    const forgotten = jobs.forgetAll().then(() => {
      ended = true;
    });
    expect(runs.map((run) => run.signal.aborted)).toEqual([true, true]);
    runs[0]?.reject(runs[0].signal.reason);
    await settle();
    expect(ended).toBe(false);
    runs[1]?.reject(runs[1].signal.reason);
    await forgotten;
    expect(jobs.read("acme")).toEqual({ state: "none" });
    expect(jobs.read("beta")).toEqual({ state: "none" });
    expect(jobs.start("acme", open, "/data/scopes/acme.sqlite", "g1")).toBe("started");
    expect(runs[2]?.signal.aborted).toBe(false);
  });

  it("a second forgetAll waits for a run the first one already forgot", async () => {
    const { dryRun, runs } = controlled();
    const { jobs } = jobsOf(dryRun);
    jobs.start("acme", open, "/data/scopes/acme.sqlite", "g1");
    void jobs.forgetAll();
    let ended = false;
    const second = jobs.forgetAll().then(() => {
      ended = true;
    });
    await settle();
    expect(ended).toBe(false);
    runs[0]?.reject(runs[0].signal.reason);
    await second;
    expect(ended).toBe(true);
  });

  it("stops every run on close and waits for the page that is running; a start after it runs no page", async () => {
    const { dryRun, runs } = controlled();
    const { jobs } = jobsOf(dryRun);
    jobs.start("acme", open, "/data/scopes/acme.sqlite", "g1");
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
    jobs.start("acme", open, "/data/scopes/acme.sqlite", "g1");
    expect(runs[1]?.signal.aborted).toBe(true);
  });
});
