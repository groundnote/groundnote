import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ROOT } from "../arch/graph.js";
import { STOP_DIR } from "../../src/holder/state.js";
import { holderId, KEYGEN, sshKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";

// `keyholder run` as a real child process holding the lock, `keyholder stop` and `resume` as second processes
// (architecture.md §16.14 4d-2, T1). The host, the notifier and the dead-man check are closed ports on 127.0.0.1, so
// nothing leaves the machine; holder, key and state are invented.

const CLI = ["--import", "tsx", join(ROOT, "src/ops/cli.ts")];
let running: ChildProcessWithoutNullStreams | undefined;

afterEach(() => {
  running?.kill("SIGKILL");
  running = undefined;
});

function holderFile(): { config: string; stateDir: string } {
  const dir = tempDir("holder-run-");
  const stateDir = join(dir, "state");
  const config = join(dir, "groundnote-holder.json");
  const key = sshKey();
  writeFileSync(
    config,
    JSON.stringify({
      instance: "inst-a",
      holder: holderId(),
      kind: "always-on",
      host: { url: "https://127.0.0.1:9", channel_spki_sha256: "0".repeat(64) },
      auth_key: key.path,
      signing_key: key.path,
      ssh_keygen: KEYGEN,
      state_dir: stateDir,
      heartbeat: { deadman_url: "https://127.0.0.1:9/ping" },
      notifier_url: "https://127.0.0.1:9/events",
    }),
    { mode: 0o600 },
  );
  return { config, stateDir };
}

function cli(args: string[]): { status: number | null; stderr: string } {
  const result = spawnSync(process.execPath, [...CLI, ...args], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
  return { status: result.status, stderr: result.stderr };
}

function waitForLine(child: ChildProcessWithoutNullStreams, event: string, timeoutMs = 30_000): Promise<string> {
  return new Promise((done, fail) => {
    let text = "";
    const timer = setTimeout(() => {
      fail(new Error(`no ${event} within ${String(timeoutMs)} ms: ${text}`));
    }, timeoutMs);
    child.stderr.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      const line = text.split("\n").find((entry) => entry.includes(`"event":"${event}"`));
      if (line !== undefined) {
        clearTimeout(timer);
        done(line);
      }
    });
  });
}

describe("keyholder run, stop and resume as processes (T1)", () => {
  it("a second process sets the stop while run holds the lock, and run sees it without a restart", async () => {
    const { config, stateDir } = holderFile();
    const child = spawn(process.execPath, [...CLI, "keyholder", "run", "--config", config], { cwd: ROOT, stdio: ["pipe", "pipe", "pipe"] });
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
