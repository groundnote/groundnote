import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readdirSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ROOT } from "../arch/graph.js";
import { generateChannelTls } from "../../src/keys/channel-tls.js";
import { cli, CLI, ENV, holderFile, waitForLine } from "./run-fixtures.js";

/**
 * A stop while a host holds the poll open, with windows of 10 s that tell the run's own timer from the request's
 * 45 s deadline: wall time against fixed limits, so it runs in `timed` (vitest.config.ts).
 */

let running: ChildProcessWithoutNullStreams | undefined;

afterEach(() => {
  running?.kill("SIGKILL");
  running = undefined;
});

describe("keyholder run, stop and resume as processes (T1)", () => {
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
