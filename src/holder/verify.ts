import { createHash } from "node:crypto";
import type { LogFields } from "../log.js";
import { checkBlobStructure } from "../sealed/blob-structure.js";
import { blobTierAllowed, canonicalJson, parseSignedStatement, verifyScopeStatement } from "../sealed/chain.js";
import { MAX_SKIP_REFS, parseSkipRef, VerifyTask, verifyPath, type AttestationBody, type SkipRef } from "../sealed/channel.js";
import { blobStrictEpoch, DATES_NAMESPACE, datesEpochCovers, datesMatch } from "../sealed/dates.js";
import { parseEnvelope, type SealedEnvelope } from "../sealed/envelope.js";
import { sealedRef } from "../sealed/ref.js";
import { sshSign } from "../sealed/ssh-signature.js";
import type { RecipientSet, SealedDates } from "../sealed/statements.js";
import { VERIFY_ANSWER, type AnswerRead, type ChannelAnswer } from "./client.js";
import { HolderError } from "./config.js";
import type { DecryptPort } from "./decrypt.js";
import type { EventInput } from "./event-schema.js";
import type { DatePin, OpenedState } from "./state.js";

/**
 * Full verification of `standard` blobs on the always-on holder (docs/architecture.md §16.14 4e-2, P5–P8, 4e-1b). Per
 * blob, before the decryption: the date pin, the blob's set among the own pins, its hash, `checkBlobStructure`, the
 * kind floor of P8 and the signer's `SealedDates`; then the own unwrap through the port, `parseEnvelope` and the
 * comparison of P6 field by field, in memory only. Only findings about the blob are signed `ok: false`; a passing
 * failure (a process that did not start or answer, a time limit) is never signed and the blob is asked for again.
 */

const ATTEST = "groundnote-sealed-attest";
const SIGN_TIMEOUT_MS = 15_000;
/**
 * One round of the poll: at most this many blobs within `VERIFY_ROUND_MS`, which also cuts the blob in work (its
 * requests and the child `age`); an `ssh-keygen` already started may add its 15 s. With hello and chains (2 × 45 s)
 * and the pause of 60 s a poll stays within the heartbeat's window of 5 minutes (`ROUND_ALIVE_MS` of `run.ts`).
 */
export const MAX_VERIFY_PER_ROUND = 16;
export const VERIFY_ROUND_MS = 90_000;
/** A set unpinned this long raises `sealed-blob-set-pin-overdue`: the warning bound of doctor `sealed-unverified`. */
export const PIN_OVERDUE_MS = 24 * 60 * 60_000;
/**
 * Passing failures of one blob hash in a process; at this one it is signed `ok: false` with `sealed-verify-transient`,
 * so a blob that only ever fails passingly cannot stay unsigned.
 */
export const TRANSIENT_SIGN_AFTER = 3;
/** Hashes remembered per process; the oldest go first and may be decrypted again. */
export const MAX_CHECKED = 4096;
/**
 * Slow answers in a row (cut by the deadline or the idle timeout after the head named the task) after which a blob is
 * deferred for the process like one too large (5g, S1 of its security review): as `TRANSIENT_SIGN_AFTER`, three give a
 * passing cause two more rounds.
 */
export const SLOW_SKIP_AFTER = 3;

export type VerifyAlarm =
  | "envelope-mismatch"
  | "sealed-blob-floor"
  | "sealed-blob-unwrap"
  | "sealed-blob-decrypt-bound"
  | "sealed-blob-fields-changed"
  | "sealed-blob-mismatch"
  | "sealed-blob-set-unpinned"
  | "sealed-verify-transient"
  | "sealed-dates-mismatch"
  | "sealed-blob-header"
  | "sealed-blob-stanza-type"
  | "sealed-blob-stanza-shape"
  | "sealed-blob-stanza-count"
  | "sealed-blob-recipient-types"
  | "sealed-blob-unknown-tag"
  | "sealed-blob-tag-twice";

/** Why a blob waits: the pin of `tier` in its scope must reach `epoch` first. */
export interface PinWait {
  tier: RecipientSet["tier"];
  epoch: number;
  /** Only a deferred `SealedDates` is the event `sealed-dates-pin-behind`; a set that waits can become overdue. */
  dates: boolean;
}

export type VerifyOutcome =
  | { action: "attest"; body: AttestationBody; ok: boolean; alarm: VerifyAlarm | null }
  | { action: "defer"; waiting: PinWait }
  | { action: "retry"; code: "sealed-blob-decrypt-transient" };

/**
 * What one process remembers of the blobs it checked: hash → the fields it checked them with and its attestation, and
 * hash → its passing failures so far. Both hold at most `limit` hashes, the oldest going first.
 */
export class VerifyMemory {
  private readonly checked = new Map<string, { fields: string; body: AttestationBody; ok: boolean }>();
  private readonly passing = new Map<string, number>();

  constructor(private readonly limit: number = MAX_CHECKED) {}

  get(hash: string): { fields: string; body: AttestationBody; ok: boolean } | undefined {
    return this.checked.get(hash);
  }

  set(hash: string, entry: { fields: string; body: AttestationBody; ok: boolean }): void {
    this.checked.delete(hash);
    if (this.checked.size >= this.limit) {
      const oldest = this.checked.keys().next();
      if (oldest.done !== true) this.checked.delete(oldest.value);
    }
    this.checked.set(hash, entry);
  }

  get size(): number {
    return this.checked.size;
  }

  /** Counts one passing failure of `hash`; the number so far. */
  failedPassingly(hash: string): number {
    const count = (this.passing.get(hash) ?? 0) + 1;
    this.passing.delete(hash);
    if (this.passing.size >= this.limit) this.passing.delete(this.passing.keys().next().value ?? "");
    this.passing.set(hash, count);
    return count;
  }
}

export interface VerifyDeps {
  keygen: string;
  instance: string;
  holder: string;
  /** The holder's `signing_key` of its file; the host checks it against the signed set (4e-1). */
  signingKey: string;
  signEnv: { HOME: string; SSH_AUTH_SOCK?: string };
  state: Pick<OpenedState, "servedScopes" | "pinStore" | "datePins" | "pinDates">;
  decrypt: DecryptPort;
  memory: VerifyMemory;
  now: () => Date;
}

const sha256 = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");
const TRANSIENT = { action: "retry", code: "sealed-blob-decrypt-transient" } as const;

/** The task without the blob: a hash checked again must come with exactly these fields and this statement. */
function fieldsOf(task: VerifyTask): string {
  return canonicalJson({ scope: task.scope, sid: task.sid, n: task.n, tier: task.tier, epoch: task.epoch, fields: task.fields, dates: task.dates });
}

/** The newest pinned epoch of `tier` in `scope`, 0 for a scope the holder does not serve. */
export function newestPin(state: Pick<OpenedState, "servedScopes" | "pinStore">, scope: string, tier: RecipientSet["tier"]): number {
  if (!state.servedScopes().includes(scope)) return 0;
  return state.pinStore(scope).history(tier).at(-1)?.set.epoch ?? 0;
}

/** The signed attestation, or null when `ssh-keygen` did not give one: a passing failure, never a finding. */
async function sign(deps: VerifyDeps, task: VerifyTask, ok: boolean): Promise<AttestationBody | null> {
  const statement = canonicalJson({ v: 1, instance: deps.instance, scope: task.scope, sid: task.sid, n: task.n, blob_sha256: task.blob_sha256, holder: deps.holder, verify_kind: "full", ok, at: deps.now().toISOString() });
  const signed = await sshSign({ keygen: deps.keygen, keyFile: deps.signingKey, namespace: ATTEST, bytes: Buffer.from(statement, "utf8"), env: deps.signEnv, timeoutMs: SIGN_TIMEOUT_MS });
  return signed.ok ? { statement, signature: signed.signature } : null;
}

type Check = { ok: true } | { ok: false; alarm: VerifyAlarm } | { ok: "defer"; waiting: PinWait } | { ok: "retry" };
const failed = (alarm: VerifyAlarm): { ok: false; alarm: VerifyAlarm } => ({ ok: false, alarm });

/** The version as served: what a `SealedDates` must name. */
function servedVersion(deps: VerifyDeps, task: VerifyTask): Parameters<typeof datesMatch>[1] {
  return { instance: deps.instance, scope: task.scope, sid: task.sid, n: task.n, blobSha256: task.blob_sha256, validUntil: task.fields.valid_until, documentDate: task.fields.document_date };
}

/** S11: a pinned version needs exactly the pinned statement and its days, before anything else is looked at. */
function pinnedDates(deps: VerifyDeps, task: VerifyTask, pin: DatePin): Check {
  if (task.dates === null || sha256(task.dates.statement) !== pin.sha256) return failed("sealed-dates-mismatch");
  const parsed = parseSignedStatement(DATES_NAMESPACE, Buffer.from(task.dates.statement, "utf8"));
  return parsed.ok && datesMatch(parsed.statement, servedVersion(deps, task)) ? { ok: true } : failed("sealed-dates-mismatch");
}

/**
 * A statement of a version not pinned (4e-1b): canonical, naming this instance and the served version, not below the
 * blob's strict epoch (S5); one above the own strict pin defers the blob, an epoch absent from the own history (voided)
 * fails; then the signature by a signer of that epoch. Any finding is `sealed-dates-mismatch`; an `ssh-keygen` that
 * cannot be started is passing.
 */
async function newDates(deps: VerifyDeps, task: VerifyTask, set: RecipientSet, dates: NonNullable<VerifyTask["dates"]>): Promise<Check> {
  const bytes = Buffer.from(dates.statement, "utf8");
  const parsed = parseSignedStatement(DATES_NAMESPACE, bytes);
  if (!parsed.ok || !datesMatch(parsed.statement, servedVersion(deps, task)) || !datesEpochCovers(parsed.statement, blobStrictEpoch(set))) return failed("sealed-dates-mismatch");
  const statement: SealedDates = parsed.statement;
  const history = deps.state.pinStore(task.scope).history("strict");
  if (statement.strict_epoch > (history.at(-1)?.set.epoch ?? 0)) return { ok: "defer", waiting: { tier: "strict", epoch: statement.strict_epoch, dates: true } };
  const epoch = history.find((pin) => pin.set.epoch === statement.strict_epoch)?.set;
  if (epoch?.tier !== "strict") return failed("sealed-dates-mismatch");
  try {
    const verified = await verifyScopeStatement({ keygen: deps.keygen, instance: deps.instance, scope: task.scope }, epoch, DATES_NAMESPACE, { bytes, signature: dates.signature });
    return verified.ok ? { ok: true } : failed("sealed-dates-mismatch");
  } catch (error) {
    if (passingSshFailure(error)) return { ok: "retry" };
    // A failure after `ssh-keygen` started (a write to its stdin) is no proof of a passing state: a finding (fail-closed).
    if (error instanceof Error && "code" in error) return failed("sealed-dates-mismatch");
    throw error;
  }
}

/**
 * Only a failure to start `ssh-keygen` (`spawn`) or to write its files before the start (`mkdtemp`, `open`) says
 * nothing about the statement (security review R1 of 4e-2); its time limit is reported as an invalid signature.
 */
export function passingSshFailure(error: unknown): boolean {
  if (!(error instanceof Error) || !("syscall" in error) || typeof error.syscall !== "string") return false;
  return error.syscall.startsWith("spawn") || error.syscall === "mkdtemp" || error.syscall === "open";
}

/**
 * P6 field by field; the length of the padded plaintext against `size_bucket` is checked before parsing, and `v` by
 * both schemas, which take 1 only.
 */
function envelopeMatches(envelope: SealedEnvelope, task: VerifyTask): boolean {
  const { fields } = task;
  return (
    envelope.scope === task.scope &&
    fields.scope === task.scope &&
    envelope.sid === task.sid &&
    fields.sid === task.sid &&
    envelope.version === task.n &&
    fields.version === task.n &&
    envelope.kind === fields.kind &&
    envelope.form === fields.form &&
    canonicalJson(envelope.subject) === canonicalJson(fields.subject) &&
    (envelope.form === "document" ? envelope.media_type : null) === fields.media_type
  );
}

/** The own unwrap and P6; the plaintext is zeroed whatever the outcome. */
async function unwrap(deps: VerifyDeps, task: VerifyTask, blob: Buffer, signal: AbortSignal | undefined): Promise<Check> {
  const result = await deps.decrypt(blob, task.fields.size_bucket, signal);
  if (!result.ok) return result.code === "sealed-blob-decrypt-transient" ? { ok: "retry" } : failed(result.code);
  try {
    if (result.plain.length !== task.fields.size_bucket) return failed("envelope-mismatch");
    const parsed = parseEnvelope(result.plain);
    return parsed.ok && envelopeMatches(parsed.envelope, task) ? { ok: true } : failed("envelope-mismatch");
  } finally {
    result.plain.fill(0);
  }
}

/** Every check before the decryption, in the order of 4e-2 and S11; `pin` is the date pin to write once they passed. */
async function beforeDecryption(deps: VerifyDeps, task: VerifyTask, blob: Buffer): Promise<{ check: Check; pin: DatePin | null }> {
  const none = (check: Check): { check: Check; pin: null } => ({ check, pin: null });
  const datePin = deps.state.datePins().find((pin) => pin.scope === task.scope && pin.sid === task.sid && pin.n === task.n);
  if (datePin !== undefined) {
    const pinned = pinnedDates(deps, task, datePin);
    if (pinned.ok !== true) return none(pinned);
  }
  // A scope not yet served, or a set above the own pin: an honest host may run ahead, so the blob waits for the pin.
  const store = deps.state.pinStore(task.scope);
  const strict = store.pinned().strict?.set;
  if (strict === undefined) return none({ ok: "defer", waiting: { tier: "strict", epoch: 1, dates: false } });
  const set = store.history(task.tier).find((pin) => pin.set.epoch === task.epoch)?.set;
  if (set === undefined) {
    if (task.epoch > newestPin(deps.state, task.scope, task.tier)) return none({ ok: "defer", waiting: { tier: task.tier, epoch: task.epoch, dates: false } });
    return none(failed("sealed-blob-set-unpinned"));
  }
  if (sha256(blob) !== task.blob_sha256) return none(failed("sealed-blob-mismatch"));
  const structure = checkBlobStructure(blob, set);
  if (!structure.ok) return none(failed(structure.code));
  if (!blobTierAllowed(strict, task.fields.kind, task.tier).ok) return none(failed("sealed-blob-floor"));
  if (datePin !== undefined || task.dates === null) return none({ ok: true });
  const dates = await newDates(deps, task, set, task.dates);
  return { check: dates, pin: dates.ok === true ? { scope: task.scope, sid: task.sid, n: task.n, sha256: sha256(task.dates.statement) } : null };
}

/**
 * Verifies one served blob. A hash checked before in this process is not decrypted again: with the same fields its
 * attestation goes out again (a lost `POST` must not hold `verify`), with other fields it is `ok: false` with the alarm
 * `sealed-blob-fields-changed`. A date pin is written before the decryption, so it stands also when the envelope then
 * fails, and is durable before the attestation is returned (S4).
 */
export async function verifyTask(deps: VerifyDeps, task: VerifyTask, signal?: AbortSignal): Promise<VerifyOutcome> {
  // `strict` blobs wait for the interactive holder (PR 6): refused before any check (S8 of the 4e-2 review).
  if (task.tier !== "standard") throw new HolderError("sealed-holder-channel-failed", "verify served a strict blob");
  const fields = fieldsOf(task);
  const seen = deps.memory.get(task.blob_sha256);
  if (seen !== undefined) {
    if (seen.fields === fields) return { action: "attest", body: seen.body, ok: seen.ok, alarm: null };
    const body = await sign(deps, task, false);
    return body === null ? TRANSIENT : { action: "attest", body, ok: false, alarm: "sealed-blob-fields-changed" };
  }
  const blob = Buffer.from(task.blob, "base64");
  const before = await beforeDecryption(deps, task, blob);
  if (before.check.ok === "defer") return { action: "defer", waiting: before.check.waiting };
  if (before.pin !== null) await deps.state.pinDates(before.pin);
  let check = before.check.ok === true ? await unwrap(deps, task, blob, signal) : before.check;
  if (check.ok === "defer") return TRANSIENT;
  if (check.ok === "retry") {
    if (deps.memory.failedPassingly(task.blob_sha256) < TRANSIENT_SIGN_AFTER) return TRANSIENT;
    check = failed("sealed-verify-transient");
  }
  const body = await sign(deps, task, check.ok);
  if (body === null) return TRANSIENT;
  deps.memory.set(task.blob_sha256, { fields, body, ok: check.ok });
  return { action: "attest", body, ok: check.ok, alarm: check.ok ? null : check.alarm };
}

const refKey = (ref: SkipRef): string => `${ref.scope}/${ref.sid}@${String(ref.n)}`;
/** The bounded form `skip` can carry (16.14 4e-2): a ref outside it is never deferred, so it cannot hang a round. */
const SKIPPABLE = /^s\d{4,12}$/;
export const skippable = (ref: SkipRef): boolean => SKIPPABLE.test(ref.sid) && ref.n <= 999_999_999;

type Entry = { ref: SkipRef; since: number } & ({ kind: "pin"; waiting: PinWait } | { kind: "retry" } | { kind: "too-large" });

/**
 * The blobs this process deferred, sent as `skip`: those that wait for a pin go once the pin of their scope reached the
 * epoch; those that failed passingly go at the start of the next round; those whose answer is longer than the holder
 * reads stay (5g). In memory only: a restart forgets them. At `MAX_SKIP_REFS` the holder asks no further.
 */
export class DeferredBlobs {
  private readonly waiting = new Map<string, Entry>();
  /** Slow answers in a row per ref; a ref read to its end starts again at 0. At most `MAX_CHECKED` refs, the oldest going first. */
  private readonly slow = new Map<string, number>();

  /** Defers a blob whose answer the holder cannot read for the rest of the process. */
  tooLarge(ref: SkipRef, now: number): void {
    const key = refKey(ref);
    this.slow.delete(key);
    this.waiting.set(key, { ref, kind: "too-large", since: now });
  }

  /** Counts a slow answer of `ref` and defers it to the next round; the number of slow answers in a row so far. */
  slowAnswer(ref: SkipRef, now: number): number {
    const key = refKey(ref);
    const count = (this.slow.get(key) ?? 0) + 1;
    this.slow.delete(key);
    if (this.slow.size >= MAX_CHECKED) this.slow.delete(this.slow.keys().next().value ?? "");
    this.slow.set(key, count);
    this.retry(ref, now);
    return count;
  }

  /** The answer of `ref` was read to its end: its slow answers no longer count. */
  answered(ref: SkipRef): void {
    this.slow.delete(refKey(ref));
  }

  /** True when the refs deferred for the rest of the process alone fill `skip`: only a restart lets the holder ask again. */
  get stalled(): boolean {
    return [...this.waiting.values()].filter((entry) => entry.kind === "too-large").length >= MAX_SKIP_REFS;
  }

  /** True when the ref was not deferred before. */
  add(ref: SkipRef, waiting: PinWait, now: number): boolean {
    const key = refKey(ref);
    const known = this.waiting.get(key);
    this.waiting.set(key, { ref, kind: "pin", waiting, since: known?.since ?? now });
    return known === undefined;
  }

  /** Defers a passing failure to the next round. */
  retry(ref: SkipRef, now: number): void {
    this.waiting.set(refKey(ref), { ref, kind: "retry", since: now });
  }

  /** At the start of a round: the passing failures are asked for again. */
  releaseRetries(): void {
    for (const [key, entry] of this.waiting) if (entry.kind === "retry") this.waiting.delete(key);
  }

  /** Drops the refs whose pin moved; answers the sets that wait longer than `PIN_OVERDUE_MS` (the round alarms each once). */
  release(state: Pick<OpenedState, "servedScopes" | "pinStore">, now: number): SkipRef[] {
    const overdue: SkipRef[] = [];
    for (const [key, entry] of this.waiting) {
      if (entry.kind !== "pin") continue;
      if (newestPin(state, entry.ref.scope, entry.waiting.tier) >= entry.waiting.epoch) this.waiting.delete(key);
      else if (!entry.waiting.dates && now - entry.since >= PIN_OVERDUE_MS) overdue.push(entry.ref);
    }
    return overdue;
  }

  refs(): SkipRef[] {
    return [...this.waiting.values()].map((entry) => entry.ref);
  }

  get full(): boolean {
    return this.waiting.size >= MAX_SKIP_REFS;
  }
}

export interface VerifyRound {
  deps: VerifyDeps;
  request: (method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal, answer?: AnswerRead) => Promise<ChannelAnswer>;
  deferred: DeferredBlobs;
  /** Sends events at once (an alarm, the event of a deferred statement); content-free by their schema. */
  send: (events: readonly EventInput[]) => Promise<void>;
  /** Whether an alarm for this key was reported before in this process. */
  first: (key: string) => boolean;
  log: (event: string, fields: LogFields) => void;
  /** The run's end. */
  signal: AbortSignal;
  /** The round's budget; `AbortSignal.timeout(VERIFY_ROUND_MS)` unless a test passes its own. */
  budget?: AbortSignal;
}

/** Only a code of the form of ours is logged from a host's answer, never its text (S1 of the 4e-2 review). */
const HOST_CODE = /^[a-z][a-z0-9-]{1,63}$/;

function hostCode(body: unknown): string | null {
  const code = typeof body === "object" && body !== null && "error" in body ? body.error : null;
  return typeof code === "string" && HOST_CODE.test(code) ? code : null;
}

async function alarm(round: VerifyRound, code: string, ref: SkipRef, reason?: string): Promise<void> {
  if (round.first(`${code} ${refKey(ref)}`)) await round.send([{ code, scope: ref.scope, ref: sealedRef(ref.scope, ref.sid, ref.n), ...(reason === undefined ? {} : { reason }) }]);
}

/**
 * One round in the poll (4e-2): `verify` with the deferred refs as `skip`, one blob at a time, each attested before
 * the next is asked for; it ends at `204`, after `MAX_VERIFY_PER_ROUND` blobs, at the end of its budget, at a refused
 * attestation (the next round asks again), at 16 deferred refs, at a ref `skip` cannot carry and when the run ends.
 */
export async function verifyRound(round: VerifyRound): Promise<void> {
  const cut = AbortSignal.any([round.signal, round.budget ?? AbortSignal.timeout(VERIFY_ROUND_MS)]);
  round.deferred.releaseRetries();
  try {
    for (let taken = 0; taken < MAX_VERIFY_PER_ROUND && !cut.aborted; taken += 1) {
      for (const ref of round.deferred.release(round.deps.state, round.deps.now().getTime())) await alarm(round, "sealed-blob-set-pin-overdue", ref);
      if (round.deferred.full) {
        // Once per process (S2 of the 5g security review): the full check stands until a restart.
        if (round.deferred.stalled && round.first("sealed-verify-stalled")) await round.send([{ code: "sealed-verify-stalled", count: MAX_SKIP_REFS }]);
        return;
      }
      const answer = await round.request("GET", verifyPath(round.deferred.refs()), undefined, cut, VERIFY_ANSWER);
      if (answer.status === 204) return;
      if (answer.status !== 200) throw new HolderError("sealed-holder-channel-failed", `verify answered ${String(answer.status)}`);
      if (answer.unread !== undefined) {
        await passOver(round, answer.unread);
        continue;
      }
      const parsed = VerifyTask.safeParse(answer.body);
      if (!parsed.success) throw new HolderError("sealed-holder-channel-failed", "the host's verify answer has another form");
      if (!(await take(round, parsed.data, cut))) return;
    }
  } catch (error) {
    // The budget's end cuts a request: the round ends, the blob is asked for again next round.
    if (cut.aborted && !round.signal.aborted && error instanceof HolderError) return;
    throw error;
  }
}

/**
 * A task the holder did not read to its end (5g): its ref, as the host named it before the body, is passed over in `skip`
 * so the oldest such blob holds up no blob behind it. Longer than the bound, it is deferred for the rest of the process;
 * cut by the deadline or the idle timeout, it is asked for again next round, and at the `SLOW_SKIP_AFTER`th slow answer
 * in a row deferred as one too large. Either way the operator hears of it once per process, with the reason. A ref of a
 * scope the holder does not serve yet waits for its strict pin as a read task of that scope does (`beforeDecryption`: an
 * honest host may run ahead), without event (point 1 of the second security review, decided by the coordinator,
 * 2026-11-17). A header out of form leaves nothing to pass over: the round fails.
 */
async function passOver(round: VerifyRound, unread: NonNullable<ChannelAnswer["unread"]>): Promise<void> {
  const ref = parseSkipRef(unread.verifyRef);
  if (ref === undefined) throw new HolderError("sealed-holder-channel-failed", "the host's unread verify answer names no ref");
  const now = round.deps.now().getTime();
  if (!round.deps.state.servedScopes().includes(ref.scope)) {
    const waiting = { tier: "strict", epoch: 1, dates: false } as const;
    round.deferred.add(ref, waiting, now);
    round.log("holder-verify-deferred", { tier: waiting.tier, epoch: waiting.epoch, dates: waiting.dates });
    return;
  }
  if (unread.reason === "slow" && round.deferred.slowAnswer(ref, now) < SLOW_SKIP_AFTER) {
    round.log("holder-verify-slow", {});
    return;
  }
  round.deferred.tooLarge(ref, now);
  round.log("holder-verify-too-large", { reason: unread.reason });
  await alarm(round, "sealed-blob-too-large", ref, unread.reason);
}

/** Verifies and attests one task; false when the round must end there. */
async function take(round: VerifyRound, task: VerifyTask, cut: AbortSignal): Promise<boolean> {
  const ref = { scope: task.scope, sid: task.sid, n: task.n };
  round.deferred.answered(ref);
  const outcome = await verifyTask(round.deps, task, cut);
  if (outcome.action !== "attest") {
    if (!skippable(ref)) {
      round.log("holder-verify-unskippable", { action: outcome.action });
      return false;
    }
    if (outcome.action === "retry") {
      round.deferred.retry(ref, round.deps.now().getTime());
      round.log("holder-verify-retry", { code: outcome.code });
      return !cut.aborted;
    }
    const added = round.deferred.add(ref, outcome.waiting, round.deps.now().getTime());
    round.log("holder-verify-deferred", { tier: outcome.waiting.tier, epoch: outcome.waiting.epoch, dates: outcome.waiting.dates });
    if (added && outcome.waiting.dates) await round.send([{ code: "sealed-dates-pin-behind", scope: task.scope, ref: sealedRef(task.scope, task.sid, task.n) }]);
    return true;
  }
  if (outcome.alarm !== null) await alarm(round, outcome.alarm, ref);
  if (cut.aborted) return false;
  const posted = await round.request("POST", "/keyholder/v1/attestations", outcome.body, cut);
  if (posted.status === 201 || posted.status === 200) return true;
  round.log("holder-attest-refused", { status: posted.status, code: hostCode(posted.body) });
  return false;
}
