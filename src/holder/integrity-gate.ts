import { createHash } from "node:crypto";
import type { Logger } from "../log.js";
import { verifySshSignature } from "../sealed/ssh-signature.js";
import type { IntegrityField, SshPublicKey } from "../sealed/statements.js";
import type { EventInput } from "./event-schema.js";
import { MAX_ALARM_KEYS } from "./events.js";
import { checkIntegrity, type IntegrityFetch, type IntegrityInput, type IntegrityOutcome, type ServedPins } from "./integrity.js";
import type { OpenedState } from "./state.js";
import { addStop, readStops } from "./stop.js";

/**
 * The integrity gate of the always-on holder (docs/architecture.md §16.16, 4f-1e-2): `checkIntegrity` against the
 * answer of `GET /keyholder/v1/integrity`, and what follows from its outcome: the stop and the alarm at a deviation,
 * the event `sealed-manifest-pin-skew` at a wait, `manifest.json` and `sealed-manifest-accepted` at `ok`, and the stop
 * `sealed-manifest-report-missing` `overdue` after 2 hours without `ok` (b8). Only `ok` opens the gate; a thrown
 * exception closes it. Off unless the holder's file sets `integrity_gate` (decided by the orchestrator, 2026-11-15).
 */

export const INTEGRITY_PATH = "/keyholder/v1/integrity";
/** The check at start and every 60 minutes (16.16 4f-1e); after a transport error or an exception at the next poll (S4). */
export const INTEGRITY_CHECK_MS = 60 * 60_000;
/** b8: 2 hours without `ok`, transport errors and waits included, add the stop `overdue`. */
export const INTEGRITY_OVERDUE_MS = 2 * 60 * 60_000;
/** The alarm `overdue` at most once per `since` and this span, over restarts (launchd restarts a crash after 10 s). */
export const OVERDUE_ALARM_MS = 60 * 60_000;

type Verify = typeof verifySshSignature;

/**
 * One spawn of `ssh-keygen -Y verify` per manifest, signature and signer set in this process (16.16 4f-1e: one per
 * manifest hash, scope and process); at most `limit` results are kept, the oldest go first. Only a valid signature is
 * kept: a refusal, a timeout (`timeout: true`) or a rejection is asked again (R7/S3 of the review of 4f-1e-2a).
 */
export function cachedVerify(verify: Verify, limit: number = MAX_ALARM_KEYS): Verify {
  const seen = new Map<string, ReturnType<Verify>>();
  return (input) => {
    const key = createHash("sha256").update(input.namespace).update("\0").update(input.message).update("\0").update(input.signature).update("\0").update(input.signers.join("\n")).digest("hex");
    const known = seen.get(key);
    if (known !== undefined) return known;
    if (seen.size >= limit) {
      const oldest = seen.keys().next();
      if (oldest.done !== true) seen.delete(oldest.value);
    }
    const result = verify(input);
    seen.set(key, result);
    const forget = (): void => {
      if (seen.get(key) === result) seen.delete(key);
    };
    result.then((verified) => {
      if (!verified.ok) forget();
    }, forget);
    return result;
  };
}

export interface IntegrityGateDeps {
  state: OpenedState;
  instance: string;
  keygen: string;
  now: () => Date;
  log: Logger;
  /** The request; a thrown error with the run's signal not aborted is a transport error (S4). */
  fetch: (signal: AbortSignal) => Promise<{ status: number; body: unknown }>;
  send: (events: readonly EventInput[]) => Promise<void>;
  /** The run's alarms once per process, shared with the pins (`BoundedOnce`). */
  first: (key: string) => boolean;
  holderKeys: readonly SshPublicKey[];
  /** `checkIntegrity` and `verifySshSignature` in production; doubles in tests. */
  check?: (input: IntegrityInput) => Promise<IntegrityOutcome>;
  verify?: Verify;
}

/** What one round gave: the outcome of the check, `error` for a thrown exception, `skipped` when no check was due. */
export type GateRound = IntegrityOutcome | { result: "error" } | { result: "skipped" };

export class IntegrityGate {
  private readonly verify: Verify;
  private readonly check: (input: IntegrityInput) => Promise<IntegrityOutcome>;
  /** The time of the last `ok`, or of the start that turned the gate on, from `manifest.json`: b8 counts from here. */
  private okAt: number | null = null;
  private dueAt: number;
  /** `prepare`, `round` and `checkNow` one after the other (4f-1e-2b-1 point 7), so two checks never read the same `last`. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: IntegrityGateDeps) {
    this.verify = cachedVerify(deps.verify ?? verifySshSignature);
    this.check = deps.check ?? checkIntegrity;
    this.dueAt = deps.now().getTime();
  }

  /**
   * The start of b8's 2 hours, read once per process from `manifest.json`, so a restart or a crash loop never sets them
   * back. They start anew where no start with the gate on wrote the file for more than 2 hours (`seen_at`): the gate was
   * off in between, or no holder ran, and neither uses up the time. A `since` ahead of the own clock counts as overdue,
   * whatever `seen_at` says (S4 of the review of 4f-1e-2a), and stays as it is (decided by the orchestrator, 2026-11-15).
   */
  private async since(): Promise<number> {
    if (this.okAt !== null) return this.okAt;
    const now = this.deps.now();
    const stored = this.deps.state.integrity();
    const ahead = stored !== null && !(Date.parse(stored.since) <= now.getTime());
    const gap = stored === null ? Number.POSITIVE_INFINITY : now.getTime() - Date.parse(stored.seen_at);
    const kept = stored !== null && (ahead || gap <= INTEGRITY_OVERDUE_MS);
    const since = kept ? stored.since : now.toISOString();
    await this.deps.state.writeIntegrity({ manifest: stored?.manifest ?? null, since, seen_at: now.toISOString(), after_fresh: stored?.after_fresh ?? true, overdue_alarm_at: kept ? stored.overdue_alarm_at : null });
    const at = Date.parse(since);
    this.okAt = Number.isFinite(at) && at <= now.getTime() ? at : Number.NEGATIVE_INFINITY;
    return this.okAt;
  }

  /** `seen_at` at every round while the gate runs (R6 of the review of 4f-1e-2a), so a restart never reads a gap that is none. */
  private async seen(): Promise<void> {
    const stored = this.deps.state.integrity();
    if (stored === null) return;
    await this.deps.state.writeIntegrity({ ...stored, seen_at: this.deps.now().toISOString() });
  }

  /**
   * A queue, not a join of calls at once: 4i needs a check begun after its release was asked for, so a second caller
   * waits and checks anew, and sees the first one's manifest as `repeat`. The queue never rejects; each caller gets its own.
   */
  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** One round of `run`: the check when it is due, then the 2 hours of b8, which are looked at every poll. */
  round(signal: AbortSignal): Promise<GateRound> {
    return this.serial(() => this.roundOnce(signal));
  }

  private async roundOnce(signal: AbortSignal): Promise<GateRound> {
    await this.since();
    const now = this.deps.now().getTime();
    const outcome = now >= this.dueAt ? await this.checkOnce(signal) : { result: "skipped" as const };
    if (signal.aborted) return outcome;
    if (outcome.result !== "skipped") this.dueAt = outcome.result === "failed" || outcome.result === "error" ? now : now + INTEGRITY_CHECK_MS;
    try {
      await this.seen();
      await this.overdue();
    } catch (error) {
      this.deps.log.error("holder-integrity-error", { name: error instanceof Error ? error.name : "unknown" });
    }
    return outcome;
  }

  /**
   * Reads or writes the start of b8: at the run's start before the first poll, so a host that holds up that poll cannot
   * make a gap of `seen_at` (S2 of the review of 4f-1e-2a), and before a check outside `round`, as `integrityGate` runs
   * one. Then b8 itself, so a poll that throws at every start still reaches the stop after 2 hours (4f-1e-2b-1 point 6).
   * A failure is logged; `round` tries again.
   */
  prepare(): Promise<void> {
    return this.serial(async () => {
      try {
        await this.since();
        await this.overdue();
      } catch (error) {
        this.deps.log.error("holder-integrity-error", { name: error instanceof Error ? error.name : "unknown" });
      }
    });
  }

  /**
   * A check anew, with its consequences; never throws while the run goes on, an exception closes the gate. One whose
   * signal aborts while it waits in the queue answers `error` without a request.
   */
  checkNow(signal: AbortSignal): Promise<IntegrityOutcome | { result: "error" }> {
    return this.serial(() => (signal.aborted ? Promise.resolve({ result: "error" as const }) : this.checkOnce(signal)));
  }

  private async checkOnce(signal: AbortSignal): Promise<IntegrityOutcome | { result: "error" }> {
    try {
      const outcome = await this.check(this.input(await this.fetched(signal)));
      // Cut before `apply`: an `ok` whose manifest.json is not written never opens the gate (S1 of the review of 4f-1e-2a).
      if (signal.aborted) return { result: "error" };
      await this.apply(outcome);
      return outcome;
    } catch (error) {
      if (signal.aborted) return { result: "error" };
      this.deps.log.error("holder-integrity-error", { name: error instanceof Error ? error.name : "unknown" });
      return { result: "error" };
    }
  }

  private async fetched(signal: AbortSignal): Promise<IntegrityFetch> {
    try {
      const answer = await this.deps.fetch(signal);
      return { kind: "answer", status: answer.status, body: answer.body };
    } catch (error) {
      if (signal.aborted) throw error;
      return { kind: "transport" };
    }
  }

  private input(fetched: IntegrityFetch): IntegrityInput {
    const { state } = this.deps;
    const served: ServedPins[] = state.servedScopes().map((scope) => {
      const store = state.pinStore(scope);
      return { scope, strict: store.history("strict"), standard: store.history("standard") };
    });
    const last = state.integrity()?.manifest ?? null;
    return {
      ctx: { keygen: this.deps.keygen, instance: this.deps.instance, now: this.deps.now(), verify: this.verify },
      fetched,
      last: last === null ? null : { seq: last.seq, sha256: last.sha256 },
      served,
      holderKeys: this.deps.holderKeys,
    };
  }

  private async apply(outcome: IntegrityOutcome): Promise<void> {
    const { log } = this.deps;
    switch (outcome.result) {
      case "failed":
        log.warn("holder-integrity-failed", outcome.cause === undefined ? {} : { cause: outcome.cause });
        return;
      case "wait":
        log.info("holder-integrity-wait", { scopes: outcome.scopes.length });
        await this.deps.send(this.skewEvents(outcome.scopes));
        return;
      case "deviation":
        log.warn("holder-integrity-deviation", { code: outcome.code, reason: outcome.reason, fields: outcome.fields.length, verified: outcome.verified });
        await this.stop(outcome.code, outcome.reason, true, outcome.reason === "values" ? outcome.fields : undefined);
        return;
      case "ok":
        await this.accept(outcome);
        return;
    }
  }

  private skewEvents(scopes: readonly string[]): EventInput[] {
    if (scopes.length === 0) return this.deps.first("integrity:pin-skew:") ? [{ code: "sealed-manifest-pin-skew" }] : [];
    return scopes.filter((scope) => this.deps.first(`integrity:pin-skew:${scope}`)).map((scope) => ({ code: "sealed-manifest-pin-skew", scope }));
  }

  /**
   * `manifest.json` first, durable, then the event; the same bytes again (`repeat`) write only the time of the `ok` and
   * raise no event (b2, S15).
   */
  private async accept(outcome: Extract<IntegrityOutcome, { result: "ok" }>): Promise<void> {
    const now = this.deps.now();
    const record = this.deps.state.integrity();
    const fresh = record?.after_fresh ?? true;
    const manifest = outcome.repeat ? (record?.manifest ?? null) : outcome.manifest;
    await this.deps.state.writeIntegrity({ manifest, since: now.toISOString(), seen_at: now.toISOString(), after_fresh: fresh && outcome.repeat, overdue_alarm_at: null });
    this.okAt = now.getTime();
    if (outcome.repeat) return;
    this.deps.log.info("holder-integrity-accepted", { seq: outcome.manifest.seq, after_fresh: fresh });
    await this.deps.send([{ code: "sealed-manifest-accepted", ...(fresh ? { reason: "after-fresh" } : {}), manifest: { seq: outcome.manifest.seq, at: outcome.manifest.at } }]);
  }

  /**
   * b8: after 2 hours without `ok` the stop and the event as for a missing report. The alarm once per process and, over
   * restarts, once per `since` and `OVERDUE_ALARM_MS` from `manifest.json`: a poll that throws at every start reaches
   * this at every start (point 6). Sent before the time is written, so a crash between them repeats it, never loses it.
   */
  private async overdue(): Promise<void> {
    const now = this.deps.now();
    if (now.getTime() - (await this.since()) < INTEGRITY_OVERDUE_MS) return;
    const stored = this.deps.state.integrity();
    const alarmAt = stored?.overdue_alarm_at ?? null;
    const last = alarmAt === null ? Number.NEGATIVE_INFINITY : Date.parse(alarmAt);
    const due = !(now.getTime() - last < OVERDUE_ALARM_MS && last <= now.getTime());
    await this.stop("sealed-manifest-report-missing", "overdue", due);
    if (!due || stored === null) return;
    await this.deps.state.writeIntegrity({ ...stored, overdue_alarm_at: now.toISOString() });
  }

  /**
   * A stop by the holder unless one of the same reason stands, so `keyholder resume` lifts it and the next round sets it
   * again while the cause remains; the alarm once per process for each code and reason, with the names of the deviating
   * `fields` where the values differ (4f-1e-2b-2 point 2).
   */
  private async stop(code: string, reason: string | null, alarm = true, fields?: readonly IntegrityField[]): Promise<void> {
    const text = reason === null ? `integrity ${code}` : `integrity ${code} ${reason}`;
    const standing = [...readStops(this.deps.state.dir).stops.values()].some((stop) => stop?.by === "holder" && stop.reason === text);
    if (!standing) addStop(this.deps.state.dir, { reason: text, by: "holder", now: this.deps.now() });
    if (alarm && this.deps.first(`integrity:${text}`)) await this.deps.send([{ code, ...(reason === null ? {} : { reason }), ...(fields === undefined ? {} : { fields }) }]);
  }
}

/**
 * The gate for 4i: a check anew before each release that passes only `ok`; `off` where the holder's file leaves the
 * switch unset, so a holder without it behaves as before 4f-1e-2 and 4i decides what `off` means for a release.
 * `busy` is a refusal named apart (#417, D462): the check's request met `503 keyholder-busy` (#414), so the re-seal
 * waits and asks again as for its uploads, while a release is refused as for `refused`.
 */
export async function integrityGate(gate: IntegrityGate | null, signal: AbortSignal): Promise<"ok" | "off" | "refused" | "busy"> {
  if (gate === null) return "off";
  await gate.prepare();
  const outcome = await gate.checkNow(signal);
  if (outcome.result === "ok") return "ok";
  return outcome.result === "failed" && outcome.cause === "busy" ? "busy" : "refused";
}
