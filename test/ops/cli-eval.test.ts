import { describe, expect, it } from "vitest";
import { evalCheck, evalRun, evalStatus, type EvalCalls } from "../../src/ops/cli-eval.js";
import { CommandError, CommandUsageError, EXIT, type CommandIo } from "../../src/ops/cli-io.js";

function harness(): { io: CommandIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const io: CommandIo = {
    env: {},
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    fetch: () => Promise.reject(new Error("no fetch in this test")),
    runner: () => ({ status: 127, stderr: "" }),
    cwd: "/",
    home: "/",
    stdin: { isTTY: false, readAll: () => Promise.resolve(""), readSecret: () => Promise.resolve(""), readLine: () => Promise.resolve("") },
  };
  return { io, out, err };
}

const metric = (name: string, status: string, numerator: number, denominator: number) => ({ metric: name, status, numerator, denominator, kinds: [] });
const RED = { scopes: [{ scope: "acme", outcome: "red", error: null, cause: null, cases: 3, metrics: [metric("capture_recall_commitments", "red", 0, 1), metric("hit_at_5_conversation", "green", 1, 1)] }] };
const GREEN = { scopes: [{ scope: "acme", outcome: "green", error: null, cause: null, cases: 3, metrics: [metric("hit_at_5_conversation", "green", 1, 1)] }] };
const FP = "c".repeat(64);

function calls(answers: Partial<Record<keyof EvalCalls, unknown>>, seen: unknown[] = []): EvalCalls {
  return {
    run: (body) => (seen.push(body), Promise.resolve(answers.run)),
    use: (body) => (seen.push(body), Promise.resolve(answers.use)),
    status: () => Promise.resolve(answers.status),
    check: (body) => (seen.push(body), Promise.resolve(answers.check)),
  };
}

describe("groundnote eval", () => {
  it("run exits 1 on a red scope and names only what is not green", async () => {
    const h = harness();
    const seen: unknown[] = [];
    expect(await evalRun(["--scope", "acme"], h.io, calls({ run: RED }, seen))).toBe(EXIT.failed);
    expect(seen).toEqual([{ scope: "acme" }]);
    expect(h.err.join("")).toContain("capture_recall_commitments 0/1");
    expect(h.err.join("")).not.toContain("hit_at_5_conversation");
  });

  it("run exits 0 only when every scope is green, and prints the answer with --json", async () => {
    const h = harness();
    expect(await evalRun(["--json"], h.io, calls({ run: GREEN }))).toBe(EXIT.ok);
    const printed = JSON.parse(h.out.join("")) as { scopes: Record<string, unknown>[] };
    expect(printed.scopes[0]).toMatchObject({ scope: "acme", outcome: "green" });
    expect(JSON.stringify(printed)).not.toContain("kinds");
    expect(await evalRun([], harness().io, calls({ run: { scopes: [] } }))).toBe(EXIT.failed);
  });

  it("names the class of a failed run, in text and in --json", async () => {
    const failed = { scopes: [{ scope: "acme", outcome: "incomplete", error: "run-failed", cause: "TypeError", cases: 3, metrics: [] }] };
    const text = harness();
    expect(await evalRun([], text.io, calls({ run: failed }))).toBe(EXIT.failed);
    expect(text.err.join("")).toContain("run-failed (TypeError)");
    const json = harness();
    await evalRun(["--json"], json.io, calls({ run: failed }));
    expect(JSON.parse(json.out.join(""))).toMatchObject({ scopes: [{ cause: "TypeError" }] });
  });

  it("status exits 1 while a metric is red", async () => {
    const h = harness();
    const status = { fingerprint: null, scopes: [{ scope: "acme", red: ["superseded_in_top_5"], adoption_paused: true, proactive_paused: false, last: { outcome: "red", finished_at: "2026-11-07T03:30:00.000Z" } }] };
    expect(await evalStatus([], h.io, calls({ status }))).toBe(EXIT.failed);
    expect(h.err.join("")).toContain("auto-adoption paused for every kind");
  });

  it("check passes only a green run of the fingerprint, and needs both flags", async () => {
    const seen: unknown[] = [];
    expect(await evalCheck(["--scope", "acme", "--fingerprint", FP], harness().io, calls({ check: { green: true } }, seen))).toBe(EXIT.ok);
    expect(seen).toEqual([{ scope: "acme", fingerprint: FP }]);
    expect(await evalCheck(["--scope", "acme", "--fingerprint", FP], harness().io, calls({ check: { green: false } }))).toBe(EXIT.failed);
    await expect(evalCheck(["--scope", "acme"], harness().io, calls({}))).rejects.toBeInstanceOf(CommandUsageError);
    await expect(evalCheck(["--scope", "acme", "--fingerprint", "xyz"], harness().io, calls({}))).rejects.toBeInstanceOf(CommandUsageError);
  });

  it("refuses an unknown answer and a bad scope", async () => {
    await expect(evalRun([], harness().io, calls({ run: { scopes: "?" } }))).rejects.toBeInstanceOf(CommandError);
    await expect(evalRun(["--scope", "../x"], harness().io, calls({}))).rejects.toBeInstanceOf(CommandUsageError);
  });
});
