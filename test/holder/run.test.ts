import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { getEventListeners } from "node:events";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ROOT } from "../arch/graph.js";
import { pause } from "../../src/holder/run.js";
import { STOP_DIR } from "../../src/holder/state.js";
import { cli, CLI, ENV, holderFile, waitForLine } from "./run-fixtures.js";

// `keyholder run` as a real child process holding the lock, `keyholder stop` and `resume` as second processes
// (architecture.md §16.14 4d-2, T1). The host, the notifier and the dead-man check are closed ports on 127.0.0.1, so
// nothing leaves the machine; holder, key and state are invented.

let running: ChildProcessWithoutNullStreams | undefined;

afterEach(() => {
  running?.kill("SIGKILL");
  running = undefined;
});

describe("the pause between two polls (R1)", () => {
  it("leaves no abort listener on the run's signal, however many rounds pass", async () => {
    const run = new AbortController();
    for (let round = 0; round < 200; round += 1) await pause(0, run.signal);
    expect(getEventListeners(run.signal, "abort")).toHaveLength(0);
    const cut = pause(60_000, run.signal);
    run.abort();
    await cut;
    expect(getEventListeners(run.signal, "abort")).toHaveLength(0);
  });
});

describe("the heartbeat with the integrity gate (4f-1e-2b-1 point 6, decided by the orchestrator, 2026-11-17)", () => {
  it("withholds the ping at the start, so a poll that throws at every start leaves the dead-man check silent", async () => {
    const { config } = holderFile(undefined, { integrity_gate: true });
    const child = spawn(process.execPath, [...CLI, "keyholder", "run", "--config", config], { cwd: ROOT, env: ENV, stdio: ["pipe", "pipe", "pipe"] });
    running = child;
    // The invented `age` turns verification off, which withholds every ping with the reason verify-off; the gate's
    // withholding comes first and names no reason.
    const withheld = await waitForLine(child, "holder-heartbeat-withheld");
    expect(withheld).not.toContain("verify-off");
    await waitForLine(child, "holder-started");
  }, 60_000);
});

describe("keyholder run, stop and resume as processes (T1)", () => {
  it("a second process sets the stop while run holds the lock, and run sees it without a restart", async () => {
    const { config, stateDir } = holderFile();
    const child = spawn(process.execPath, [...CLI, "keyholder", "run", "--config", config], { cwd: ROOT, env: ENV, stdio: ["pipe", "pipe", "pipe"] });
    running = child;
    const started = await waitForLine(child, "holder-started");
    expect(started).toContain('"fresh":true');

    const busy = cli(["keyholder", "resume", "--config", config]);
    expect(busy.status).toBe(1);
    expect(busy.stderr).toContain("sealed-holder-state-busy");

    const seen = waitForLine(child, "holder-stop-seen");
    const stop = cli(["keyholder", "stop", "--config", config, "--reason", "invented reason"]);
    expect(stop.status).toBe(0);
    expect(await seen).toContain('"added":1');
    expect(readdirSync(join(stateDir, STOP_DIR))).toHaveLength(1);

    const ended = new Promise<number | null>((done) => child.on("exit", done));
    child.kill("SIGTERM");
    expect(await ended).toBe(0);
    running = undefined;

    const resumed = cli(["keyholder", "resume", "--config", config, "--json"]);
    expect(resumed.status).toBe(0);
    expect(readdirSync(join(stateDir, STOP_DIR))).toEqual([]);
  }, 90_000);
});
