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

describe("keyholder run, stop and resume as processes (T1)", () => {
  it("a second process sets the stop while run holds the lock, and run sees it without a restart", async () => {
    const { config, stateDir } = holderFile();
    const child = spawn(process.execPath, [...CLI, "keyholder", "run", "--config", config], { cwd: ROOT, env: ENV, stdio: ["pipe", "pipe", "pipe"] });
    running = child;
    // The invented `age` of the holder's file does not exist: the holder runs on without verification (4e-2).
    const verifyOff = waitForLine(child, "holder-verify-off");
    const started = await waitForLine(child, "holder-started");
    expect(started).toContain('"fresh":true');
    expect(await verifyOff).toContain('"code":"sealed-age-missing"');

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
