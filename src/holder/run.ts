import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "../log.js";
import type { SealedContext } from "../sealed/chain.js";
import { trustedSshKeygen } from "../sealed/keygen-path.js";
import type { RecipientSet } from "../sealed/statements.js";
import { HolderClient } from "./client.js";
import { directListenParts } from "../sealed/direct.js";
import { channelAddress, HolderError, type HolderConfig } from "./config.js";
import { ageDecrypter, trustedAge, type DecryptPort } from "./decrypt.js";
import { signingKeyPort, startDirect, type DirectListener } from "./direct.js";
import type { EventInput } from "./event-schema.js";
import { alarmEvents, BoundedOnce, Notifier } from "./events.js";
import { HEARTBEAT_INTERVAL_MS, hostOnThisMachine, startHeartbeat } from "./heartbeat.js";
import { IntegrityGate, INTEGRITY_PATH } from "./integrity-gate.js";
import { holderHost, readMachineId } from "./lock.js";
import { ownAuthKey } from "./own-key.js";
import type { HttpsTransport } from "./https.js";
import { applyChains, ChainsAnswer, type PinReport } from "./pins.js";
import { HeldRevocations, relayRound, rewindAfterPins, servedStrict, verifyBySshKeygen } from "./revocations.js";
import { openState, type OpenedState } from "./state.js";
import { StopWatch } from "./stop.js";
import { DeferredBlobs, VerifyMemory, verifyRound, type VerifyDeps } from "./verify.js";

/**
 * `groundnote keyholder run` and `first-use` (docs/architecture.md §16.14 4d-2): the always-on holder's process. It
 * holds the lock of `state_dir`, says hello with its `state_id`, polls its chains and pins, watches `stop.d/` on a
 * timer of its own, sends events and its heartbeat, and verifies the `standard` blobs the host serves (4e-2), also
 * while a stop stands; with `integrity_gate` set it runs the integrity gate (16.16 4f-1e-2). It takes revocations from
 * the host's relay in every poll and, with `direct` set, over the direct path (4h), in a fresh state and under a stop
 * too. It releases and re-seals nothing yet: those gates come with 4i and 4j, and while `fresh` is true
 * or a stop stands they stay shut.
 */

export const POLL_MS = 60_000;
/** `stop.d/` is read on its own timer, so a poll the host holds up never delays a stop (S2 of the 4d-2 review). */
export const STOP_CHECK_MS = 1_000;
/**
 * The heartbeat goes out only while a poll round ended within this span (and the stop timer ran within
 * `STOP_ALIVE_MS`): a round is at most two requests of `REQUEST_DEADLINE_MS`, the pins and `POLL_MS` of rest.
 */
export const ROUND_ALIVE_MS = HEARTBEAT_INTERVAL_MS;
export const STOP_ALIVE_MS = 30 * STOP_CHECK_MS;

export interface HolderRuntime {
  config: HolderConfig;
  signEnv: { HOME: string; SSH_AUTH_SOCK?: string };
  log: Logger;
  transport: HttpsTransport;
  now: () => Date;
  uid: number;
  /** The own unwrap; absent in production, where `age` of the holder's file is checked and started (4e-2). */
  decrypt?: DecryptPort;
}

/** `/etc/machine-id`, or on macOS the platform UUID; the value `sealed-holder-same-machine` compares on the host (P17). */
export function machineId(): string {
  const id = readMachineId();
  if (id === null) throw new HolderError("sealed-holder-machine-unknown", "neither /etc/machine-id nor the macOS platform UUID is readable");
  return id;
}

/**
 * `keyholder first-use` ends with the bootstrap of its scope or not at all (R5 of the 4d-2 review): a run that pinned
 * no bootstrap, because the scope is pinned already or the host serves no strict epoch 1, is
 * `sealed-first-use-no-bootstrap`, never a silent exit 0. An alarm stays the report's, with exit 3.
 */
export function requireBootstrap(report: PinReport, scope: string): PinReport {
  if (report.alarms.length > 0 || report.pinned.some((pin) => pin.scope === scope && pin.ground === "first-use-confirmed")) return report;
  throw new HolderError("sealed-first-use-no-bootstrap", `no bootstrap of ${scope} was pinned: the scope is pinned already, or the host serves no strict epoch 1 for it`);
}

/** The checked `ssh-keygen` of the holder's file; `keyholder resume` needs it too, to check the lists (4h). */
export function keygenOf(config: HolderConfig): string {
  const keygen = trustedSshKeygen(config.ssh_keygen);
  if (!keygen.ok) throw new HolderError(keygen.code, keygen.detail);
  return keygen.path;
}

async function fetchChains(client: HolderClient, signal?: AbortSignal): Promise<ChainsAnswer> {
  const answer = await client.request("GET", "/keyholder/v1/chains", undefined, signal);
  if (answer.status !== 200) throw new HolderError("sealed-holder-channel-failed", `chains answered ${String(answer.status)}`);
  const parsed = ChainsAnswer.safeParse(answer.body);
  if (!parsed.success) throw new HolderError("sealed-holder-channel-failed", "the host's chains answer has another form");
  return parsed.data;
}

/** Waits `ms` or until `signal` aborts; the timer removes its listener from `signal` either way (R1 of the 4d-2 review). */
export async function pause(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (!(error instanceof Error && error.name === "AbortError")) throw error;
  }
}

interface Loop {
  runtime: HolderRuntime;
  state: OpenedState;
  notifier: Notifier;
  client: HolderClient;
  ctx: Omit<SealedContext, "scope">;
  process: string;
  machine: string;
  alarmed: BoundedOnce;
  /** Null when `age` of the holder's file did not pass its check: the holder runs, but attests nothing. */
  verify: { deps: VerifyDeps; deferred: DeferredBlobs } | null;
  /** Null unless the holder's file sets `integrity_gate`: then the holder neither asks nor writes nor stops for it. */
  integrity: IntegrityGate | null;
  /** The revocations held, shared with the direct listener, and the relay's cursor (R14). */
  held: HeldRevocations;
  relay: { since: string | null };
}

/** The host's relay of revocations (R14), after the pins, so a scope pinned this round is served at once. */
function relay(loop: Loop, signal: AbortSignal): Promise<void> {
  const { config } = loop.runtime;
  return relayRound({
    gate: { instance: config.instance, now: loop.runtime.now, strictOf: servedStrict(loop.state) },
    keygen: loop.ctx.keygen,
    held: loop.held,
    verify: verifyBySshKeygen,
    request: (path, cut) => loop.client.request("GET", path, undefined, cut),
    cursor: loop.relay,
    log: loop.runtime.log,
    signal,
  });
}

/** Spools and sends events without holding up the caller; a failure to spool is logged by its class, never lost silently. */
function send(loop: Pick<Loop, "notifier" | "runtime">, events: readonly EventInput[]): Promise<void> {
  return events
    .reduce((previous, event) => previous.then(() => loop.notifier.emit(event)), Promise.resolve())
    .catch((error: unknown) => {
      loop.runtime.log.error("holder-event-spool-failed", { name: error instanceof Error ? error.name : "unknown" });
    });
}

/**
 * One poll: hello with the current `state_id`, the chains, the pins; a channel failure is logged by code and retried.
 * The run's signal cuts a request and stops between two pin steps, so SIGTERM ends a poll at once (R2).
 */
async function poll(loop: Loop, signal: AbortSignal): Promise<void> {
  const { runtime } = loop;
  try {
    const hello = await loop.client.request(
      "POST",
      "/keyholder/v1/hello",
      { machine: loop.machine, process: loop.process, state_id: loop.state.current().state_id, verify: loop.verify === null ? "off" : "on", integrity: loop.integrity === null ? "off" : "on", ...loop.state.journal().head() },
      signal,
    );
    if (hello.status !== 204) throw new HolderError("sealed-holder-channel-failed", `hello answered ${String(hello.status)}`);
    const report = await applyChains({ ctx: loop.ctx, holder: runtime.config.holder, state: loop.state, answer: await fetchChains(loop.client, signal), signal });
    if (report.ignored > 0) runtime.log.warn("holder-scopes-ignored", { count: report.ignored });
    await send(loop, [...report.pinned.map((pin): EventInput => ({ code: "sealed-epoch-pinned", scope: pin.scope, reason: pin.ground })), ...alarmEvents(report.alarms, loop.alarmed)]);
    rewindAfterPins(loop.relay, report.pinned);
    await relay(loop, signal);
    if (loop.verify !== null) {
      await verifyRound({
        ...loop.verify,
        request: (method, path, body, cut, answer) => loop.client.request(method, path, body, cut, answer),
        send: (events) => send(loop, events),
        first: (key) => loop.alarmed.first(key),
        log: (event, fields) => {
          runtime.log.info(event, fields);
        },
        signal,
      });
    }
  } catch (error) {
    if (signal.aborted) return;
    if (!(error instanceof HolderError)) throw error;
    runtime.log.warn("holder-channel", { code: error.code });
    if (error.code === "sealed-channel-key-mismatch" && loop.alarmed.first(error.code)) await send(loop, [{ code: error.code }]);
  }
}

/** The stop timer: reads `stop.d/` every `STOP_CHECK_MS`, whatever the poll does, and reports each new stop. */
function watchStops(loop: Pick<Loop, "notifier" | "runtime">, onCheck: () => void): () => void {
  const stops = new StopWatch(loop.runtime.config.state_dir);
  const check = (): void => {
    const seen = stops.check();
    onCheck();
    if (seen.added.length === 0) return;
    loop.runtime.log.warn("holder-stop-seen", { added: seen.added.length });
    void send(
      loop,
      seen.added.map((added) => ({ code: "sealed-holder-stop", reason: added === ".unreadable" ? "unreadable" : "set" })),
    );
  };
  check();
  const timer = setInterval(check, STOP_CHECK_MS);
  return () => {
    clearInterval(timer);
  };
}

/**
 * The end of a run (S9/R7 of the 4d-2 review): `end` cuts every send in flight, the notifier's queue and the state's
 * writer are drained while the lock is held, then `release` closes the writer and frees the lock, so no send that
 * finishes later writes the spool without it.
 */
export async function endRun(input: { end: AbortController; notifier: Pick<Notifier, "drain">; state: OpenedState }): Promise<void> {
  input.end.abort();
  await input.notifier.drain();
  await input.state.writer.run(() => undefined);
  input.state.release();
}

/**
 * The port of the own unwrap: the runtime's, or `age` of the holder's file once it passed its check. Without it the
 * holder runs on (stop, pins and heartbeat matter more for operation, and a verification never releases anything) and
 * attests nothing, so no `ok: true` is said; the state stays visible until fixed (16.14 4e-2): the alarm
 * `sealed-holder-verify-off` every `HEARTBEAT_INTERVAL_MS`, `verify: off` in hello for doctor, and the heartbeat to
 * `heartbeat.fail_url` or withheld.
 */
function decryptOf(runtime: HolderRuntime): DecryptPort | { code: "sealed-age-missing" | "sealed-age-untrusted" } {
  if (runtime.decrypt !== undefined) return runtime.decrypt;
  const age = trustedAge(runtime.config, { uid: runtime.uid });
  if (!age.ok) {
    runtime.log.warn("holder-verify-off", { code: age.code });
    return { code: age.code };
  }
  return ageDecrypter(age.age);
}

/** Whether the alarm `sealed-holder-verify-off` is due again: once per heartbeat period while verification is off. */
export function verifyOffDue(lastAt: number | null, now: number): boolean {
  return lastAt === null || now - lastAt >= HEARTBEAT_INTERVAL_MS;
}

/** Runs until `signal` aborts; the lock of `state_dir` is held throughout and released at the end. */
export async function runHolder(runtime: HolderRuntime, signal: AbortSignal): Promise<void> {
  const { config } = runtime;
  const ctx = { keygen: keygenOf(config), instance: config.instance };
  const machine = machineId();
  // Before the lock: a holder whose own key cannot be read never starts with the gate (4f-1e-2b-2 point 1).
  const holderKeys = config.integrity_gate === true ? [ownAuthKey(config)] : [];
  const state = openState({ dir: config.state_dir, instance: config.instance, holder: config.holder, now: runtime.now(), uid: runtime.uid, host: holderHost(runtime.signEnv.HOME, runtime.uid) });
  // With the gate, no round before the first finished one (4f-1e-2b-1 point 6): a poll that throws at every start leaves
  // the dead-man check silent. Without it the start counts as the last round, as 4d-2 built it.
  let roundAt = config.integrity_gate === true ? Number.NEGATIVE_INFINITY : Date.now();
  let stopCheckAt = Date.now();
  const decrypt = decryptOf(runtime);
  const heartbeat = startHeartbeat({
    url: config.heartbeat.deadman_url,
    ...(config.heartbeat.fail_url === undefined ? {} : { failUrl: config.heartbeat.fail_url }),
    transport: runtime.transport,
    log: runtime.log,
    alive: () => Date.now() - roundAt <= ROUND_ALIVE_MS && Date.now() - stopCheckAt <= STOP_ALIVE_MS,
    degraded: () => typeof decrypt !== "function",
  });
  // SIGTERM cuts a send at once; `end` also where the run ends by an error.
  const end = new AbortController();
  const notifier = new Notifier({ url: config.notifier_url, instance: config.instance, holder: config.holder, transport: runtime.transport, state, now: runtime.now, signal: AbortSignal.any([signal, end.signal]) });
  const verify =
    typeof decrypt === "function"
      ? { deps: { keygen: ctx.keygen, instance: config.instance, holder: config.holder, signingKey: config.signing_key, signEnv: runtime.signEnv, state, decrypt, memory: new VerifyMemory(), now: runtime.now }, deferred: new DeferredBlobs() }
      : null;
  const client = new HolderClient({ config, keygen: ctx.keygen, signEnv: runtime.signEnv, now: runtime.now });
  const alarmed = new BoundedOnce();
  const sendTo = (events: readonly EventInput[]): Promise<void> => send({ notifier, runtime }, events);
  const integrity =
    config.integrity_gate === true
      ? new IntegrityGate({ state, instance: config.instance, keygen: ctx.keygen, now: runtime.now, log: runtime.log, fetch: (cut) => client.request("GET", INTEGRITY_PATH, undefined, cut), send: sendTo, first: (key) => alarmed.first(key), holderKeys })
      : null;
  const loop: Loop = { runtime, state, notifier, ctx, machine, verify, integrity, process: randomBytes(16).toString("hex"), alarmed, client, held: new HeldRevocations(state), relay: { since: null } };
  const stopWatching = watchStops(loop, () => {
    stopCheckAt = Date.now();
  });
  let direct: DirectListener | null = null;
  try {
    runtime.log.info("holder-started", { state_id: state.current().state_id, fresh: state.current().fresh, start: state.started });
    if (config.direct !== undefined) {
      const sign = signingKeyPort({ keygen: ctx.keygen, signingKey: config.signing_key, signEnv: runtime.signEnv });
      direct = await startDirect({ instance: config.instance, holder: config.holder, keygen: ctx.keygen, state, held: loop.held, now: runtime.now, log: runtime.log, verify: verifyBySshKeygen, sign }, directListenParts(config.direct.listen));
      runtime.log.info("holder-direct-listening", { port: direct.port });
    }
    if (state.lockCleared !== null) runtime.log.warn("holder-lock-cleared", { code: "sealed-holder-lock-cleared", pid: state.lockCleared.pid });
    // The fresh state's event was spooled where the state was made (`openState`, `reset-state`); this sends it.
    await notifier.flush();
    const same = await hostOnThisMachine(channelAddress(config).host);
    if (same === null) runtime.log.warn("holder-self-check-unresolved", {});
    if (same === true) await send(loop, [{ code: "sealed-holder-same-machine" }]);
    if (integrity !== null) await integrity.prepare();
    let offAlarmAt: number | null = null;
    // A call, not the property: SIGTERM may come during the poll, and the check after it must read it anew.
    const ended = (): boolean => signal.aborted;
    while (!ended()) {
      if (typeof decrypt !== "function" && verifyOffDue(offAlarmAt, Date.now())) {
        offAlarmAt = Date.now();
        await send(loop, [{ code: "sealed-holder-verify-off", reason: decrypt.code }]);
      }
      await poll(loop, signal);
      if (ended()) break;
      // After the poll, so the pins the check reads are the newest; the check runs while a stop stands, as verification does.
      if (loop.integrity !== null) await loop.integrity.round(signal);
      if (ended()) break;
      await notifier.flush();
      await notifier.digestIfDue();
      roundAt = Date.now();
      await pause(POLL_MS, signal);
    }
  } finally {
    // No send at the end: unsent events stay in the spool for the next run, so the lock goes before launchd's SIGKILL.
    stopWatching();
    heartbeat.stop();
    // Before the lock goes: no message is taken that the state could no longer hold.
    await direct?.close();
    await endRun({ end, notifier, state });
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
  const state = openState({ dir: config.state_dir, instance: config.instance, holder: config.holder, now: runtime.now(), uid: runtime.uid, host: holderHost(runtime.signEnv.HOME, runtime.uid) });
  try {
    const client = new HolderClient({ config, keygen: ctx.keygen, signEnv: runtime.signEnv, now: runtime.now });
    const answer = await fetchChains(client);
    const own = answer.scopes.filter((entry) => entry.scope === scope);
    if (own.length === 0) throw new HolderError("sealed-first-use-mismatch", `the host serves no chain of ${scope} that names this holder`);
    return requireBootstrap(await applyChains({ ctx, holder: config.holder, state, answer: { scopes: own }, firstUse: { scope, compare } }), scope);
  } finally {
    await state.writer.run(() => undefined);
    state.release();
  }
}
