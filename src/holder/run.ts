import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Logger } from "../log.js";
import type { SealedContext } from "../sealed/chain.js";
import { trustedSshKeygen } from "../sealed/keygen-path.js";
import type { RecipientSet } from "../sealed/statements.js";
import { HolderClient } from "./client.js";
import { channelAddress, HolderError, type HolderConfig } from "./config.js";
import { Notifier } from "./events.js";
import { hostOnThisMachine, startHeartbeat } from "./heartbeat.js";
import type { HttpsTransport } from "./https.js";
import { applyChains, ChainsAnswer, type PinReport } from "./pins.js";
import { openState, type OpenedState } from "./state.js";
import { StopWatch } from "./stop.js";

/**
 * `groundnote keyholder run` and `first-use` (docs/architecture.md §16.14 4d-2): the always-on holder's process. It
 * holds the lock of `state_dir`, says hello with its `state_id`, polls its chains and pins, watches `stop.d/`, sends
 * events and its heartbeat. It releases and re-seals nothing in 4d-2: those gates come with 4i and 4j, and while
 * `fresh` is true or a stop stands they stay shut.
 */

export const POLL_MS = 60_000;
export const STOP_CHECK_MS = 1_000;

export interface HolderRuntime {
  config: HolderConfig;
  signEnv: { HOME: string; SSH_AUTH_SOCK?: string };
  log: Logger;
  transport: HttpsTransport;
  now: () => Date;
  uid: number;
}

/** `/etc/machine-id`, or on macOS the platform UUID; the value `sealed-holder-same-machine` compares on the host (P17). */
export function machineId(): string {
  try {
    const id = readFileSync("/etc/machine-id", "utf8").trim();
    if (/^[\x21-\x7e]{1,128}$/.test(id)) return id;
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error;
  }
  if (process.platform === "darwin") {
    const out = spawnSync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { encoding: "utf8", shell: false, timeout: 5_000 });
    const uuid = /"IOPlatformUUID" = "([0-9A-F-]{36})"/.exec(out.stdout)?.[1];
    if (uuid !== undefined) return uuid;
  }
  throw new HolderError("sealed-holder-machine-unknown", "neither /etc/machine-id nor the macOS platform UUID is readable");
}

function keygenOf(config: HolderConfig): string {
  const keygen = trustedSshKeygen(config.ssh_keygen);
  if (!keygen.ok) throw new HolderError(keygen.code, keygen.detail);
  return keygen.path;
}

async function fetchChains(client: HolderClient): Promise<ChainsAnswer> {
  const answer = await client.request("GET", "/keyholder/v1/chains");
  if (answer.status !== 200) throw new HolderError("sealed-holder-channel-failed", `chains answered ${String(answer.status)}`);
  const parsed = ChainsAnswer.safeParse(answer.body);
  if (!parsed.success) throw new HolderError("sealed-holder-channel-failed", "the host's chains answer has another form");
  return parsed.data;
}

async function reportPins(notifier: Notifier, report: PinReport, alarmed: Set<string>): Promise<void> {
  for (const pin of report.pinned) await notifier.emit({ code: "sealed-epoch-pinned", scope: pin.scope, reason: pin.ground });
  for (const alarm of report.alarms) {
    // One event per alarm and process: a fork stays a fork at every poll.
    const key = `${alarm.code} ${alarm.scope} ${alarm.tier ?? ""} ${String(alarm.epoch ?? "")}`;
    if (alarmed.has(key)) continue;
    alarmed.add(key);
    await notifier.emit({ code: alarm.code, scope: alarm.scope });
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((done) => {
    if (signal.aborted) {
      done();
      return;
    }
    const timer = setTimeout(done, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        done();
      },
      { once: true },
    );
  });
}

interface Loop {
  runtime: HolderRuntime;
  state: OpenedState;
  notifier: Notifier;
  client: HolderClient;
  ctx: Omit<SealedContext, "scope">;
  process: string;
  machine: string;
  alarmed: Set<string>;
}

/** One poll: hello with the current `state_id`, the chains, the pins; a channel failure is logged by code and retried. */
async function poll(loop: Loop): Promise<void> {
  const { runtime } = loop;
  try {
    const hello = await loop.client.request("POST", "/keyholder/v1/hello", { machine: loop.machine, process: loop.process, state_id: loop.state.current().state_id });
    if (hello.status !== 204) throw new HolderError("sealed-holder-channel-failed", `hello answered ${String(hello.status)}`);
    const report = await applyChains({ ctx: loop.ctx, holder: runtime.config.holder, state: loop.state, answer: await fetchChains(loop.client) });
    await reportPins(loop.notifier, report, loop.alarmed);
  } catch (error) {
    if (!(error instanceof HolderError)) throw error;
    runtime.log.warn("holder-channel", { code: error.code });
    if (error.code === "sealed-channel-key-mismatch" && !loop.alarmed.has(error.code)) {
      loop.alarmed.add(error.code);
      await loop.notifier.emit({ code: error.code });
    }
  }
}

/** Runs until `signal` aborts; the lock of `state_dir` is held throughout and released at the end. */
export async function runHolder(runtime: HolderRuntime, signal: AbortSignal): Promise<void> {
  const { config } = runtime;
  const ctx = { keygen: keygenOf(config), instance: config.instance };
  const machine = machineId();
  const state = openState({ dir: config.state_dir, instance: config.instance, now: runtime.now(), uid: runtime.uid });
  const heartbeat = startHeartbeat({ url: config.heartbeat.deadman_url, transport: runtime.transport, log: runtime.log });
  try {
    const notifier = new Notifier({ url: config.notifier_url, instance: config.instance, holder: config.holder, transport: runtime.transport, state, now: runtime.now });
    runtime.log.info("holder-started", { state_id: state.current().state_id, fresh: state.current().fresh, start: state.started });
    if (state.started === "fresh") await notifier.emit({ code: "sealed-holder-fresh" });
    if (await hostOnThisMachine(channelAddress(config).host)) await notifier.emit({ code: "sealed-holder-same-machine" });
    const loop: Loop = { runtime, state, notifier, ctx, machine, process: randomBytes(16).toString("hex"), alarmed: new Set(), client: new HolderClient({ config, keygen: ctx.keygen, signEnv: runtime.signEnv, now: runtime.now }) };
    const stops = new StopWatch(config.state_dir);
    let nextPoll = 0;
    while (!signal.aborted) {
      const seen = stops.check();
      if (seen.added.length > 0) {
        runtime.log.warn("holder-stop-seen", { added: seen.added.length });
        for (const added of seen.added) await notifier.emit({ code: "sealed-holder-stop", reason: added === ".unreadable" ? "unreadable" : "set" });
      }
      if (Date.now() >= nextPoll) {
        await poll(loop);
        await notifier.flush();
        await notifier.digestIfDue();
        nextPoll = Date.now() + POLL_MS;
      }
      await sleep(STOP_CHECK_MS, signal);
    }
  } finally {
    heartbeat.stop();
    await state.writer.run(() => undefined);
    state.release();
    runtime.log.info("holder-stopped", {});
  }
}

/**
 * `keyholder first-use`: the bootstrap of `scope` after the person compared it with `--expect` (`compare` throws
 * `sealed-first-use-mismatch`), then the epochs after it as `run` pins them. Takes the lock, so `run` is stopped.
 */
export async function firstUse(runtime: HolderRuntime, scope: string, compare: (set: RecipientSet) => void): Promise<PinReport> {
  const { config } = runtime;
  const ctx = { keygen: keygenOf(config), instance: config.instance };
  const state = openState({ dir: config.state_dir, instance: config.instance, now: runtime.now(), uid: runtime.uid });
  try {
    const client = new HolderClient({ config, keygen: ctx.keygen, signEnv: runtime.signEnv, now: runtime.now });
    const answer = await fetchChains(client);
    const own = answer.scopes.filter((entry) => entry.scope === scope);
    if (own.length === 0) throw new HolderError("sealed-first-use-mismatch", `the host serves no chain of ${scope} that names this holder`);
    return await applyChains({ ctx, holder: config.holder, state, answer: { scopes: own }, firstUse: { scope, compare } });
  } finally {
    await state.writer.run(() => undefined);
    state.release();
  }
}
