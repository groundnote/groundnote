import { spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../arch/graph.js";
import { holderId, KEYGEN, sshKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";

/** `keyholder run` and its second processes, for the holder's process tests. */

export const CLI = ["--import", "tsx", join(ROOT, "src/ops/cli.ts")];
// The holder's local id lands in HOME (`localIdPath`): the processes get a home in this file's tmpdir, never the real one.
export const ENV = { ...process.env, HOME: tempDir("holder-run-home-") };

export function holderFile(host: { url: string; pin: string } = { url: "https://127.0.0.1:9", pin: "0".repeat(64) }, extra: Record<string, unknown> = {}): { config: string; stateDir: string } {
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
      identity: "/invented/holder/identity",
      age: { bin: "/invented/libexec/age", plugin: "/invented/libexec/age-plugin-se" },
      state_dir: stateDir,
      heartbeat: { deadman_url: "https://127.0.0.1:9/ping" },
      notifier_url: "https://127.0.0.1:9/events",
      ...extra,
    }),
    { mode: 0o600 },
  );
  return { config, stateDir };
}

export function cli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [...CLI, ...args], { cwd: ROOT, env: ENV, encoding: "utf8", timeout: 60_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

export function waitForLine(child: ChildProcessWithoutNullStreams, event: string, timeoutMs = 30_000): Promise<string> {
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
