import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "../log.js";
import type { SealedContext } from "../sealed/chain.js";
import { trustedSshKeygen } from "../sealed/keygen-path.js";
import { REQUEST_WAIT_CEILING_S, REQUESTS_PATH, ReleaseTask } from "../sealed/channel.js";
import type { JournalHead, RecipientSet } from "../sealed/statements.js";
import { ChannelQueue, HolderClient, type ChannelAnswer } from "./client.js";
import { directListenParts } from "../sealed/direct.js";
import { channelAddress, HolderError, type HolderConfig } from "./config.js";
import { ageDecrypter, trustedAge, type DecryptPort } from "./decrypt.js";
import { signingKeyPort, startDirect, type DirectListener } from "./direct.js";
import { ageEncrypter, type EncryptPort } from "./encrypt.js";
import type { EventInput } from "./event-schema.js";
import { alarmEvents, BoundedOnce, heldEvents, Notifier, OTHER_CODE, refusedEvents, releaseEvents, resealEvents, resealFailedEvents, spoolBrokenEvents, unreportedEvents, type ReleaseAnswer } from "./events.js";
import { HEARTBEAT_INTERVAL_MS, hostOnThisMachine, startHeartbeat } from "./heartbeat.js";
import { IntegrityGate, integrityGate, INTEGRITY_PATH } from "./integrity-gate.js";
import { holderHost, readMachineId } from "./lock.js";
import { outcomeSigner, ReleaseOutcomes, type OutcomeDeps } from "./outcomes.js";
import { ownAuthKey } from "./own-key.js";
import type { HttpsTransport } from "./https.js";
import { applyChains, ChainsAnswer, type PinReport } from "./pins.js";
import { ReleaseDecisions } from "./release.js";
import { resealScope, resealSigner, type ResealDeps, type ResealReport } from "./reseal.js";
import { HeldRevocations, relayRound, rewindAfterPins, servedStrict, unlistedScopes, verifyBySshKeygen } from "./revocations.js";
import { CallerSink, deliverySigner, EndpointSink, releaseToCaller, releaseToEndpoint, type CallerRelease, type EndpointRelease } from "./sinks.js";
import { openState, type OpenedState } from "./state.js";
import { StopWatch } from "./stop.js";
import { DeferredBlobs, VerifyMemory, verifyRound, type VerifyDeps } from "./verify.js";

/**
 * `groundnote keyholder run` and `first-use` (docs/architecture.md §16.14 4d-2): the always-on holder's process. It
 * holds the lock of `state_dir`, says hello with its `state_id`, polls its chains and pins, watches `stop.d/` on a
 * timer of its own, sends events and its heartbeat, and verifies the `standard` blobs the host serves (4e-2), also
 * while a stop stands; with `integrity_gate` set it runs the integrity gate (16.16 4f-1e-2). It takes revocations from
 * the host's relay in every poll and, with `direct` set, over the direct path (4h), in a fresh state and under a stop
 * too. Only with the `release` block and the own unwrap it asks the host for requests and releases them (16.18 4i-6c)
 * and re-seals the `standard` blobs of its scopes to its newest pinned standard epoch, at the start and after each pin of
 * one (16.19 4j-4). While `fresh` is true or a stop stands no release and no re-seal passes.
 */

export const POLL_MS = 60_000;
/** `stop.d/` is read on its own timer, so a poll the host holds up never delays a stop (S2 of the 4d-2 review). */
export const STOP_CHECK_MS = 1_000;
/**
 * The heartbeat goes out only while a poll round ended within this span (and the stop timer ran within
 * `STOP_ALIVE_MS`). A round is `POLL_MS` of rest, the pins, and its requests (hello, chains, the relay, the integrity
 * check when due, each up to `REQUEST_DEADLINE_MS`, and the verification within `VERIFY_ROUND_MS`); each request may
 * first wait for the holder's one place, behind at most one request each of the request loop, the re-seal and a
 * release's gate (#417, D462). Usually that is milliseconds: a re-seal holds the place for one request at a time, never
 * while it waits after busy. The hello reads its head in the decisions' turn, so it also waits for a re-seal item in
 * progress, and an upload answered busy waits in that turn (Option X of 4j-4): `BUSY_WAIT_MS` each time, as often as the
 * host answers busy, until the run's end or a stop. So a host that holds every request to its deadline (about 7.5
 * minutes a round), or one that answers the uploads busy at once, makes a round longer than this span, and then the
 * dead-man check rightly goes silent (taken as it is, decided by the coordinator for 0.1.0).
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
  /** The encryption of the re-seal; absent in production, where it is the same checked `age` (16.19 4j-3). */
  encrypt?: EncryptPort;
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
  /** The revocations held, shared with the direct listener and the decisions of release, and the relay's cursor (R14). */
  held: HeldRevocations;
  relay: { since: string | null };
  /** The one queue of hello, poll, outcome, frame and report (16.18 4i-6b, w6). */
  channel: ChannelQueue;
  /** Null without the `release` block: then nothing of release is made. */
  release: ReleaseWiring | null;
  /** Null where release is not wired (j9): then nothing is re-sealed. */
  reseal: ResealRuns | null;
}

/** What a hello says besides the journal's head. */
export interface HelloFields {
  machine: string;
  process: string;
  verify: "on" | "off";
  integrity: "on" | "off";
  /** Whether the wiring of release was made, not whether the holder file has the block (w21, k3). */
  release: "on" | "off";
}

/** The hello through the channel's queue, its head read in the queue's turn right before it is sent (w5, w6). */
export function hello(channel: Pick<ChannelQueue, "headed">, fields: HelloFields, head: () => Promise<JournalHead>, signal: AbortSignal): Promise<ChannelAnswer> {
  return channel.headed(head, (read) => ({ method: "POST", path: "/keyholder/v1/hello", body: { ...fields, ...read } }), signal);
}

/**
 * The head a hello carries (w5): with release through `ReleaseDecisions.head()`, in the decisions' turn, so it never lies
 * below an outcome made already (decision (a) of the 4i-4a security round); without it from the state, as before.
 */
export function helloHead(state: Pick<OpenedState, "current" | "journal">, release: Pick<ReleaseWiring, "decisions"> | null): () => Promise<JournalHead> {
  if (release !== null) return () => release.decisions.head();
  return () => Promise.resolve({ state_id: state.current().state_id, ...state.journal().head() });
}

/** The one wiring of release under `run` (16.18 4i-6b): made only with the `release` block. */
export interface ReleaseWiring {
  decisions: ReleaseDecisions;
  outcomes: ReleaseOutcomes;
  endpoint: EndpointSink;
  caller: CallerSink;
  /** One release into an `endpoint` sink, its events sent (4i-6c picks the sink by `task.sink`). */
  toEndpoint: (task: ReleaseTask) => Promise<EndpointRelease>;
  /** One release into `caller`, its events sent. */
  toCaller: (task: ReleaseTask) => Promise<CallerRelease>;
}

/**
 * What the wiring takes. Nothing of the test seam of both sinks: it has no way in from `run` (w19). `state` is the
 * opened state itself, never a copy, so the one-per-state check of `ReleaseDecisions` and `ReleaseOutcomes` holds (S4 of
 * the 4i-6a security review).
 */
export interface ReleaseWiringInput {
  config: HolderConfig;
  keygen: string;
  signEnv: HolderRuntime["signEnv"];
  state: OpenedState;
  /** The run's `HeldRevocations`, through which the relay and the direct path hold revocations (w7). */
  held: HeldRevocations;
  channel: ChannelQueue;
  /** The own unwrap of 4e-2. */
  decrypt: DecryptPort;
  /** `integrityGate()` of 16.16 with the run's gate. */
  gate: () => Promise<"ok" | "off" | "refused" | "busy">;
  now: () => Date;
  /** The run's end, for the wait of `caller` (w25). */
  signal: AbortSignal;
  /** Spools and sends events; never rejects (`send` of the run). */
  send: (events: readonly EventInput[]) => Promise<void>;
  /** The run's `BoundedOnce`. */
  once: Pick<BoundedOnce, "first">;
  log: Pick<Logger, "error">;
}

/**
 * The ports `refused`, `held` and `unreported` of `ReleaseOutcomes`: each maps what it hears to events and sends them
 * without waiting. None throws, whatever the mapping or the send does (S2 of the 4i-6a security review): `refused` and
 * `unreported` run before their line is dropped, and a throw there would keep it in the spool.
 */
export function outcomePorts(input: Pick<ReleaseWiringInput, "send" | "once" | "log">): Pick<OutcomeDeps, "refused" | "held" | "unreported"> {
  const emit = (events: () => EventInput[]): void => {
    try {
      void input.send(events());
    } catch (error) {
      input.log.error("holder-release-event-failed", { name: error instanceof Error ? error.name : "unknown" });
    }
  };
  return {
    refused: (refused) => {
      emit(() => refusedEvents(refused));
    },
    held: (held) => {
      emit(() => heldEvents(held, input.once));
    },
    unreported: (dropped) => {
      emit(() => unreportedEvents(dropped));
    },
  };
}

/**
 * Runs one release and sends its events. A spool found broken (w12) is sent as its event before the error goes on, also
 * when the value was delivered to an endpoint already and the answer that would say so is lost (S4 of the 4i-6a
 * security review).
 */
async function evented<R>(input: Pick<ReleaseWiringInput, "send" | "once">, task: ReleaseTask, run: () => Promise<R>, as: (result: R) => ReleaseAnswer): Promise<R> {
  let result: R;
  try {
    result = await run();
  } catch (error) {
    if (error instanceof HolderError && error.code === "sealed-holder-outcome-spool-broken") await input.send(spoolBrokenEvents(task, input.once));
    throw error;
  }
  await input.send(releaseEvents(task, as(result), input.once));
  return result;
}

/**
 * Makes, only with the `release` block, the one `ReleaseDecisions` (with the run's `HeldRevocations`, `release.caps`,
 * `release.endpoints`, the gate, the list check of V1 and the own unwrap), the one `ReleaseOutcomes`, the `EndpointSink`
 * with the same `release.endpoints` (w18) and the `CallerSink`, all sending through the channel's queue (w6, w7). Without
 * the block it makes nothing.
 */
export function releaseWiring(input: ReleaseWiringInput): ReleaseWiring | null {
  const { config, state, held, keygen, channel, now } = input;
  const { release } = config;
  if (release === undefined) return null;
  const listCheck = { state, held, keygen, instance: config.instance, holder: config.holder };
  const decisions = new ReleaseDecisions({
    instance: config.instance,
    keygen,
    state,
    held,
    caps: release.caps,
    endpoints: release.endpoints,
    verifyRevocation: verifyBySshKeygen,
    listed: async (scope) => (await unlistedScopes(listCheck, [scope])).length === 0,
    gate: input.gate,
    now,
    decrypt: input.decrypt,
  });
  const signing = { keygen, signingKey: config.signing_key, signEnv: input.signEnv };
  const outcomes = new ReleaseOutcomes({ instance: config.instance, holder: config.holder, state, sign: outcomeSigner(signing), client: channel, now, ...outcomePorts(input) });
  const endpoint = new EndpointSink({ instance: config.instance, holder: config.holder, endpoints: release.endpoints, sign: deliverySigner(signing), now });
  const caller = new CallerSink({ client: channel, outcomes, now, signal: input.signal });
  return {
    decisions,
    outcomes,
    endpoint,
    caller,
    toEndpoint: (task) => evented(input, task, () => releaseToEndpoint({ decisions, outcomes, sink: endpoint, task }), (result) => ({ sink: "endpoint", result })),
    toCaller: (task) => evented(input, task, () => releaseToCaller({ decisions, outcomes, sink: caller, task }), (result) => ({ sink: "caller", result })),
  };
}

/** The path of the request poll: the longest wait and the journal's head the host checks (4i-4a). */
export function requestsPath(head: JournalHead): string {
  const query = new URLSearchParams({ wait: String(REQUEST_WAIT_CEILING_S), state_id: head.state_id, journal_lines: String(head.journal_lines), journal_sha256: head.journal_sha256, journal_prev: head.journal_prev });
  return `${REQUESTS_PATH}?${query.toString()}`;
}

/** What the request loop takes (16.18 4i-6c). */
export interface RequestLoopInput {
  release: Pick<ReleaseWiring, "decisions" | "outcomes" | "toEndpoint" | "toCaller">;
  channel: Pick<ChannelQueue, "headed">;
  /** The run's end (w25): no ask after it. */
  signal: AbortSignal;
  log: Pick<Logger, "warn">;
  /** `pause` of the run; a test counts the waits. */
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** `Date.now`; a test moves it. */
  clock?: () => number;
}

/**
 * A `204` that came sooner than this after the poll was sent did not wait for `wait` (the host holds the poll
 * `REQUEST_WAIT_CEILING_S` until a request opens): the next ask waits `POLL_MS`, so a host that answers at once causes
 * one signed poll a minute, as after a denial (w8, way A, decided by the orchestrator, 2026-11-18). 5 s below the wait.
 */
export const EARLY_EMPTY_MS = (REQUEST_WAIT_CEILING_S - 5) * 1000;

/**
 * One ask: the spool, then one request through the channel's queue with the head read in its turn, decided and handed to
 * the sink `task.sink` names (w23: the loop picks the sink object, the decision binds the sink to the operation's); the
 * wait before the next ask, `POLL_MS` after a denial (w8), an early `204` or an answer other than a request or none.
 */
async function askOnce(input: RequestLoopInput): Promise<number> {
  const { release, channel, signal, log } = input;
  const clock = input.clock ?? Date.now;
  await release.outcomes.flush();
  let sentAt = 0;
  const answer = await channel.headed(
    () => release.decisions.head(),
    (head) => {
      sentAt = clock();
      return { method: "GET", path: requestsPath(head) };
    },
    signal,
  );
  if (answer.status === 204) return clock() - sentAt < EARLY_EMPTY_MS ? POLL_MS : 0;
  const task = answer.status === 200 ? ReleaseTask.safeParse(answer.body) : null;
  if (!task?.success) {
    log.warn("holder-release-poll", { status: answer.status });
    return POLL_MS;
  }
  const result = task.data.sink === "caller" ? await release.toCaller(task.data) : await release.toEndpoint(task.data);
  return result.verdict === "denied" ? POLL_MS : 0;
}

/**
 * The request loop beside the poll loop (w1, w2), so a release never holds the round the heartbeat reads: one request at
 * a time until the run's signal. A channel failure, `409 sealed-holder-journal-behind` or `503 keyholder-busy` wait
 * `POLL_MS`; a throw that is no `HolderError` ends the loop and the run.
 */
export async function requestLoop(input: RequestLoopInput): Promise<void> {
  const wait = input.wait ?? pause;
  // A call, not the property: the signal may abort during an ask, and the check after it must read it anew.
  const ended = (): boolean => input.signal.aborted;
  while (!ended()) {
    let rest: number;
    try {
      rest = await askOnce(input);
    } catch (error) {
      if (ended()) return;
      if (!(error instanceof HolderError)) throw error;
      input.log.warn("holder-release-poll", { code: error.code });
      rest = POLL_MS;
    }
    if (rest > 0) await wait(rest, input.signal);
  }
}

/** What the re-seal loop takes (16.19 4j-4): the deps of `resealScope` with the run's end as their signal. */
export interface ResealLoopInput {
  deps: ResealDeps & { signal: AbortSignal };
  /** The scopes a run is asked for at the start: those the holder serves. */
  served: () => string[];
  /** Spools and sends events; never rejects (`send` of the run). */
  send: (events: readonly EventInput[]) => Promise<void>;
  once: Pick<BoundedOnce, "first">;
  log: Pick<Logger, "info" | "warn">;
}

/**
 * A run the integrity gate did not let start (`off` with the reason `integrity`). A run it cut (`halted`) is not asked
 * again: that run sent its events, and a host that answers `ok` and then fails each item's check could repeat them every
 * round (S1 of the D466 security review); the next pin or start takes it.
 */
function heldByGate(report: ResealReport): boolean {
  return report.verdict === "off" && report.reason === "integrity";
}

/**
 * The re-seal under `run` (16.19 4j-4, j6): a run of each served scope at the start and one after each pin of a standard
 * epoch, one run at a time, beside the poll loop so a run never holds the round the heartbeat reads. The runs due start
 * once a poll round ended, the first one included: the host verifies one message of a holder at a time and answers
 * another `503 keyholder-busy`, and the round's requests go through the plain client too. A run cut by a stop, a failure
 * or the run's end is not resumed; the next pin, or the next start, takes what is left. With `integrity_gate`, a run the
 * gate did not let start is due again at the end of the next round, until the gate answers `ok` or a stop ends it (D466):
 * the manifest that names a new standard epoch can only be signed after that epoch, so the holder pins it first and the
 * gate waits until the manifest comes. Without the gate `integrityGate` answers `off` and never `ok`, so nothing is due again.
 * `resealScope` decides per scope whether anything is due (the own head, the block, stop, `fresh` and the gate, asked
 * anew each time). An error it throws that is a `HolderError` ends that run with `sealed-reseal-halted` and its code,
 * the loop goes on; any other ends the loop and the run, as in the request loop.
 */
export class ResealRuns {
  private readonly due = new Set<string>();
  private wake: (() => void) | null = null;

  constructor(private readonly input: ResealLoopInput) {}

  /** In a poll: a run of each scope that pinned a standard epoch (j6), started when the round ended. */
  pinned(pins: readonly Pick<PinReport["pinned"][number], "scope" | "tier">[]): void {
    for (const pin of pins) if (pin.tier === "standard") this.due.add(pin.scope);
  }

  /** A poll round ended: the runs due start now, unless runs are going already. */
  roundEnded(): void {
    this.wake?.();
  }

  /** Until the run's signal; never resolves early while it stands. */
  async loop(): Promise<void> {
    const { signal } = this.input.deps;
    // A call, not the property: the run may end while a run of a scope is going, and each check must read it anew.
    const ended = (): boolean => signal.aborted;
    for (const scope of this.input.served()) this.due.add(scope);
    while (!ended()) {
      await this.idle(signal);
      // What was due when the round ended; a scope pinned during these runs waits for the end of a later round.
      const taken = [...this.due];
      this.due.clear();
      for (const scope of taken) {
        if (ended()) break;
        await this.runOnce(scope);
      }
    }
  }

  /** Waits for the end of a round or of the run. */
  private idle(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((done) => {
      const finish = (): void => {
        signal.removeEventListener("abort", finish);
        this.wake = null;
        done();
      };
      this.wake = finish;
      signal.addEventListener("abort", finish, { once: true });
    });
  }

  private async runOnce(scope: string): Promise<void> {
    const { deps, send, once, log } = this.input;
    let report: ResealReport;
    try {
      report = await resealScope(deps, scope);
    } catch (error) {
      if (deps.signal.aborted) {
        // A failure of its own after the run's end is still logged; the run's end itself is not.
        if (!(error instanceof HolderError && error.code === "sealed-holder-run-ended")) log.warn("holder-reseal-failed", { code: error instanceof HolderError ? error.code : OTHER_CODE });
        return;
      }
      if (!(error instanceof HolderError)) throw error;
      log.warn("holder-reseal-failed", { code: error.code });
      await send(resealFailedEvents(scope, error.code));
      return;
    }
    // Added after the round's runs were taken, so it runs at the end of the next round, not again in this one.
    if (deps.config.integrity_gate === true && heldByGate(report)) this.due.add(scope);
    if (report.verdict === "refused") log.warn("holder-reseal-refused", { status: report.status });
    if (report.verdict === "ended" || report.verdict === "halted") {
      log.info("holder-reseal", { verdict: report.verdict, resealed: report.resealed, skipped: report.skipped.length, ...(report.verdict === "halted" ? { reason: report.reason } : {}) });
    }
    await send(resealEvents(scope, report, once));
  }
}

/**
 * The run's end as one controller whose reason is always a `HolderError` (S3 of the 4i-6a security review): an outcome's
 * POST or a report cut by it fails as a channel failure does and keeps the outcome, instead of throwing a bare
 * `AbortError` past the events of a value already delivered.
 */
export function runEnd(signal: AbortSignal): AbortController {
  const end = new AbortController();
  const stop = (): void => {
    end.abort(runEnded());
  };
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  return end;
}

function runEnded(): HolderError {
  return new HolderError("sealed-holder-run-ended", "the run ended");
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
    const fields: HelloFields = { machine: loop.machine, process: loop.process, verify: loop.verify === null ? "off" : "on", integrity: loop.integrity === null ? "off" : "on", release: loop.release === null ? "off" : "on" };
    const said = await hello(loop.channel, fields, helloHead(loop.state, loop.release), signal);
    if (said.status !== 204) throw new HolderError("sealed-holder-channel-failed", `hello answered ${String(said.status)}`);
    const report = await applyChains({ ctx: loop.ctx, holder: runtime.config.holder, state: loop.state, answer: await fetchChains(loop.client, signal), signal });
    if (report.ignored > 0) runtime.log.warn("holder-scopes-ignored", { count: report.ignored });
    await send(loop, [...report.pinned.map((pin): EventInput => ({ code: "sealed-epoch-pinned", scope: pin.scope, reason: pin.ground })), ...alarmEvents(report.alarms, loop.alarmed)]);
    rewindAfterPins(loop.relay, report.pinned);
    loop.reseal?.pinned(report.pinned);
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
 * The end of a run (S9/R7 of the 4d-2 review): `end` cuts every send in flight, the request loop ends its release in
 * flight (w25), the notifier's queue and the state's writer are drained while the lock is held, then `release` closes
 * the writer and frees the lock, so no send that finishes later writes the spool without it. `loop` never rejects.
 */
export async function endRun(input: { end: AbortController; notifier: Pick<Notifier, "drain">; state: Pick<OpenedState, "writer" | "release">; loop?: Promise<unknown> }): Promise<void> {
  input.end.abort(runEnded());
  await input.loop;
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

/**
 * The wiring of release under `run`, with the runtime's parts. With the block but without the own unwrap (`age` did not
 * pass its check) nothing of release is made, since nothing could be opened, and the run logs why.
 */
export function releaseOf(input: Omit<ReleaseWiringInput, "config" | "signEnv" | "now" | "log" | "decrypt"> & { runtime: HolderRuntime; decrypt: ReturnType<typeof decryptOf> }): ReleaseWiring | null {
  const { runtime, decrypt, ...rest } = input;
  if (runtime.config.release === undefined) return null;
  if (typeof decrypt !== "function") {
    runtime.log.warn("holder-release-off", { code: decrypt.code });
    return null;
  }
  return releaseWiring({ ...rest, config: runtime.config, signEnv: runtime.signEnv, now: runtime.now, log: runtime.log, decrypt });
}

/** The encryption of the re-seal: the runtime's, or `age` of the holder's file once it passed its check. */
function encryptOf(runtime: HolderRuntime): EncryptPort | { code: "sealed-age-missing" | "sealed-age-untrusted" } {
  if (runtime.encrypt !== undefined) return runtime.encrypt;
  const age = trustedAge(runtime.config, { uid: runtime.uid });
  return age.ok ? ageEncrypter(age.age) : { code: age.code };
}

/**
 * The re-seal under `run` (16.19 4j-4), made only where the wiring of release was made (the `release` block and the own
 * unwrap, j9): the decisions' queue of that wiring, the run's gate, the own unwrap, the encryption, the `signing_key` and
 * the plain client (4j-3). Without an encryption, which in production is the same checked `age` as the unwrap, the run
 * logs why and re-seals nothing.
 */
function resealOf(
  input: Omit<ResealLoopInput, "deps" | "log"> & { runtime: HolderRuntime; release: Pick<ReleaseWiring, "decisions"> | null; decrypt: ReturnType<typeof decryptOf> } & Pick<ResealDeps, "keygen" | "state" | "gate" | "channel"> & { signal: AbortSignal },
): ResealRuns | null {
  const { runtime, release, decrypt } = input;
  if (release === null || typeof decrypt !== "function") return null;
  const encrypt = encryptOf(runtime);
  if (typeof encrypt !== "function") {
    runtime.log.warn("holder-reseal-off", { code: encrypt.code });
    return null;
  }
  const { config } = runtime;
  const sign = resealSigner({ keygen: input.keygen, signingKey: config.signing_key, signEnv: runtime.signEnv });
  const deps = { config, keygen: input.keygen, state: input.state, decisions: release.decisions, gate: input.gate, decrypt, encrypt, sign, channel: input.channel, now: runtime.now, signal: input.signal };
  return new ResealRuns({ deps, served: input.served, send: input.send, once: input.once, log: runtime.log });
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
  // SIGTERM cuts a send at once; `end` also where the run ends by an error or the request loop failed.
  const end = runEnd(signal);
  const ending = end.signal;
  const notifier = new Notifier({ url: config.notifier_url, instance: config.instance, holder: config.holder, transport: runtime.transport, state, now: runtime.now, signal: ending });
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
  const held = new HeldRevocations(state);
  const channel = new ChannelQueue({ client, signal: ending });
  const gate = (): Promise<"ok" | "off" | "refused" | "busy"> => integrityGate(integrity, ending);
  const release = releaseOf({ runtime, state, held, channel, decrypt, keygen: ctx.keygen, gate, signal: ending, send: sendTo, once: alarmed });
  const reseal = resealOf({ runtime, release, decrypt, keygen: ctx.keygen, state, gate, channel: client, signal: ending, served: () => state.servedScopes(), send: sendTo, once: alarmed });
  const loop: Loop = { runtime, state, notifier, ctx, machine, verify, integrity, process: randomBytes(16).toString("hex"), alarmed, client, held, relay: { since: null }, channel, release, reseal };
  const stopWatching = watchStops(loop, () => {
    stopCheckAt = Date.now();
  });
  let direct: DirectListener | null = null;
  // The failure of the request loop and of the re-seal loop, if one ended by one; neither rejects, so `endRun` can wait
  // for both before the lock goes.
  let releasing: Promise<{ error: unknown } | null> = Promise.resolve(null);
  let resealing: Promise<{ error: unknown } | null> = Promise.resolve(null);
  const failing = (error: unknown): { error: unknown } => {
    end.abort(runEnded());
    return { error };
  };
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
    if (release !== null) releasing = requestLoop({ release, channel, signal: ending, log: runtime.log }).then(() => null, failing);
    // After the gate's start, as release; its runs start once the first round ended (j6, j9).
    if (reseal !== null) resealing = reseal.loop().then(() => null, failing);
    let offAlarmAt: number | null = null;
    // A call, not the property: SIGTERM may come during the poll, and the check after it must read it anew.
    const ended = (): boolean => ending.aborted;
    while (!ended()) {
      if (typeof decrypt !== "function" && verifyOffDue(offAlarmAt, Date.now())) {
        offAlarmAt = Date.now();
        await send(loop, [{ code: "sealed-holder-verify-off", reason: decrypt.code }]);
      }
      await poll(loop, ending);
      if (ended()) break;
      // After the poll, so the pins the check reads are the newest; the check runs while a stop stands, as verification does.
      if (loop.integrity !== null) await loop.integrity.round(ending);
      if (ended()) break;
      reseal?.roundEnded();
      await notifier.flush();
      await notifier.digestIfDue();
      roundAt = Date.now();
      await pause(POLL_MS, ending);
    }
  } finally {
    // No send at the end: unsent events stay in the spool for the next run, so the lock goes before launchd's SIGKILL.
    stopWatching();
    heartbeat.stop();
    // Before the lock goes: no message is taken that the state could no longer hold.
    await direct?.close();
    await endRun({ end, notifier, state, loop: Promise.all([releasing, resealing]) });
    runtime.log.info("holder-stopped", {});
  }
  const failed = (await releasing) ?? (await resealing);
  if (failed !== null) throw failed.error;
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
