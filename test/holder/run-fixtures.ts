import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../arch/graph.js";
import { holderId, KEYGEN, sshKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";

/** `keyholder run` and its second processes, for the holder's process tests. */

const CLI = ["--import", "tsx", join(ROOT, "src/ops/cli.ts")];
// The holder's local id lands in HOME (`localIdPath`): the processes get a home in this file's tmpdir, never the real one.
const ENV = { ...process.env, HOME: tempDir("holder-run-home-") };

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

/** The stderr of a run since its spawn, and per event where the line the last wait for it took ends. */
interface Stderr {
  text: string;
  taken: Map<string, number>;
}

// Kept from the spawn, not from the first wait: run writes several lines in one synchronous stretch, a loaded machine
// reads them as one chunk, and a wait begun after that chunk would never see the lines in it.
const stderrOf = new WeakMap<ChildProcessWithoutNullStreams, Stderr>();

/** `keyholder run` as a child process whose stderr `waitForLine` reads. */
export function spawnRun(config: string): ChildProcessWithoutNullStreams {
  const child = spawn(process.execPath, [...CLI, "keyholder", "run", "--config", config], { cwd: ROOT, env: ENV, stdio: ["pipe", "pipe", "pipe"] });
  const stderr: Stderr = { text: "", taken: new Map() };
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr.text += chunk;
  });
  stderrOf.set(child, stderr);
  return child;
}

/** The next whole line of `event` after the one the previous wait for it took, whether it came before this call or not. */
export function waitForLine(child: ChildProcessWithoutNullStreams, event: string, timeoutMs = 30_000): Promise<string> {
  const stderr = stderrOf.get(child);
  if (stderr === undefined) return Promise.reject(new Error("waitForLine reads only a child of spawnRun"));
  const take = (): string | undefined => {
    const at = stderr.text.indexOf(`"event":"${event}"`, stderr.taken.get(event) ?? 0);
    const end = at === -1 ? -1 : stderr.text.indexOf("\n", at);
    if (end === -1) return undefined;
    stderr.taken.set(event, end + 1);
    return stderr.text.slice(stderr.text.lastIndexOf("\n", at) + 1, end);
  };
  return new Promise((done, fail) => {
    const check = (): void => {
      const line = take();
      if (line === undefined) return;
      clearTimeout(timer);
      child.stderr.off("data", check);
      done(line);
    };
    const timer = setTimeout(() => {
      child.stderr.off("data", check);
      fail(new Error(`no ${event} within ${String(timeoutMs)} ms: ${stderr.text.slice(stderr.taken.get(event) ?? 0)}`));
    }, timeoutMs);
    child.stderr.on("data", check);
    check();
  });
}
