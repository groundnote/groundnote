import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { getEventListeners } from "node:events";
import { readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ROOT } from "../arch/graph.js";
import { pause } from "../../src/holder/run.js";
import { STOP_DIR } from "../../src/holder/state.js";
import { generateChannelTls } from "../../src/keys/channel-tls.js";
import { holderId, KEYGEN, sshKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";

// `keyholder run` as a real child process holding the lock, `keyholder stop` and `resume` as second processes
// (architecture.md §16.14 4d-2, T1). The host, the notifier and the dead-man check are closed ports on 127.0.0.1, so
// nothing leaves the machine; holder, key and state are invented.

const CLI = ["--import", "tsx", join(ROOT, "src/ops/cli.ts")];
// The holder's local id lands in HOME (`localIdPath`): the processes get a home in this file's tmpdir, never the real one.
const ENV = { ...process.env, HOME: tempDir("holder-run-home-") };
let running: ChildProcessWithoutNullStreams | undefined;

afterEach(() => {
  running?.kill("SIGKILL");
  running = undefined;
});

function holderFile(host: { url: string; pin: string } = { url: "https://127.0.0.1:9", pin: "0".repeat(64) }): { config: string; stateDir: string } {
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
      host: { url: host.url, channel_spki_sha256: host.pin },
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
  const result = spawnSync(process.execPath, [...CLI, ...args], { cwd: ROOT, env: ENV, encoding: "utf8", timeout: 60_000 });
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

  it("a stop takes hold while a host holds the poll open (S2)", async () => {
    const tls = generateChannelTls(new Date());
    let reached = 0;
    // Takes the request and never answers: without its own timer the stop would wait for the request's deadline.
    const hanging = createServer({ key: tls.keyPem, cert: tls.certPem }, () => {
      reached += 1;
    });
    await new Promise<void>((done) => hanging.listen(0, "127.0.0.1", done));
    try {
      const { config, stateDir } = holderFile({ url: `https://127.0.0.1:${String((hanging.address() as AddressInfo).port)}`, pin: tls.spki_sha256 });
      const child = spawn(process.execPath, [...CLI, "keyholder", "run", "--config", config], { cwd: ROOT, env: ENV, stdio: ["pipe", "pipe", "pipe"] });
      running = child;
      await waitForLine(child, "holder-started");
      const until = Date.now() + 20_000;
      while (reached === 0 && Date.now() < until) await new Promise((done) => setTimeout(done, 50));
      expect(reached).toBe(1);
      const seen = waitForLine(child, "holder-stop-seen", 10_000);
      expect(cli(["keyholder", "stop", "--config", config, "--reason", "invented reason"]).status).toBe(0);
      expect(await seen).toContain('"added":1');

      // SIGTERM cuts the hanging poll (R2): the run ends well before the request's 45 s deadline and frees the lock.
      const ended = new Promise<number | null>((done) => child.on("exit", done));
      const stopped = waitForLine(child, "holder-stopped", 10_000);
      child.kill("SIGTERM");
      await stopped;
      expect(await ended).toBe(0);
      running = undefined;
      expect(readdirSync(stateDir).filter((name) => name.startsWith("lock"))).toEqual([]);
    } finally {
      hanging.closeAllConnections();
      await new Promise((done) => hanging.close(done));
    }
  }, 90_000);
});
