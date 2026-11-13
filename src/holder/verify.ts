import { createHash } from "node:crypto";
import type { LogFields } from "../log.js";
import { checkBlobStructure } from "../sealed/blob-structure.js";
import { blobTierAllowed, canonicalJson, parseSignedStatement, verifyScopeStatement } from "../sealed/chain.js";
import { MAX_SKIP_REFS, VerifyTask, verifyPath, type AttestationBody, type SkipRef } from "../sealed/channel.js";
import { blobStrictEpoch, DATES_NAMESPACE, datesEpochCovers, datesMatch } from "../sealed/dates.js";
import { parseEnvelope, type SealedEnvelope } from "../sealed/envelope.js";
import { sealedRef } from "../sealed/ref.js";
import { sshSign } from "../sealed/ssh-signature.js";
import type { RecipientSet, SealedDates } from "../sealed/statements.js";
import type { ChannelAnswer } from "./client.js";
import { HolderError } from "./config.js";
import type { DecryptPort } from "./decrypt.js";
import type { EventInput } from "./event-schema.js";
import type { DatePin, OpenedState } from "./state.js";

/**
 * Full verification of `standard` blobs on the always-on holder (docs/architecture.md §16.14 4e-2, P5–P8, 4e-1b). Per
 * blob, before the decryption: the date pin, the blob's set among the own pins, its hash, `checkBlobStructure`, the
 * kind floor of P8 and the signer's `SealedDates`; then the own unwrap through the port, `parseEnvelope` and the
 * comparison of P6 field by field, in memory only. It signs a `full` `SealedAttest` with `ok` true or false and zeroes
 * the plaintext. A blob hash is decrypted once per process.
 */

const ATTEST = "groundnote-sealed-attest";
const SIGN_TIMEOUT_MS = 15_000;
/** Blobs taken in one round, and the time after which no further one is started, so the poll stays within the heartbeat. */
export const MAX_VERIFY_PER_ROUND = 16;
export const VERIFY_ROUND_MS = 30_000;

export type VerifyAlarm =
  | "envelope-mismatch"
  | "sealed-blob-floor"
  | "sealed-blob-unwrap"
  | "sealed-blob-decrypt-bound"
  | "sealed-blob-fields-changed"
  | "sealed-blob-mismatch"
  | "sealed-blob-set-unpinned"
  | "sealed-dates-mismatch"
  | "sealed-blob-header"
  | "sealed-blob-stanza-type"
  | "sealed-blob-stanza-shape"
  | "sealed-blob-stanza-count"
  | "sealed-blob-recipient-types"
  | "sealed-blob-unknown-tag"
  | "sealed-blob-tag-twice";

/** Why a blob waits: the pin of `tier` in its scope must reach `epoch` first. */
export interface Waiting {
  tier: RecipientSet["tier"];
  epoch: number;
  /** Only a deferred `SealedDates` is the event `sealed-dates-pin-behind`; the other waits are logged. */
  dates: boolean;
}

export type VerifyOutcome = { action: "attest"; body: AttestationBody; ok: boolean; alarm: VerifyAlarm | null } | { action: "defer"; waiting: Waiting };

/** What one process remembers of the blobs it checked: hash → the fields it checked them with and its attestation. */
export class VerifyMemory {
  readonly checked = new Map<string, { fields: string; body: AttestationBody; ok: boolean }>();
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

/** The task without the blob: a hash checked again must come with exactly these fields and this statement. */
function fieldsOf(task: VerifyTask): string {
  return canonicalJson({ scope: task.scope, sid: task.sid, n: task.n, tier: task.tier, epoch: task.epoch, fields: task.fields, dates: task.dates });
}

/** The newest pinned epoch of `tier` in `scope`, 0 for a scope the holder does not serve. */
export function newestPin(state: Pick<OpenedState, "servedScopes" | "pinStore">, scope: string, tier: RecipientSet["tier"]): number {
  if (!state.servedScopes().includes(scope)) return 0;
  return state.pinStore(scope).history(tier).at(-1)?.set.epoch ?? 0;
}

async function sign(deps: VerifyDeps, task: VerifyTask, ok: boolean): Promise<AttestationBody> {
  const statement = canonicalJson({ v: 1, instance: deps.instance, scope: task.scope, sid: task.sid, n: task.n, blob_sha256: task.blob_sha256, holder: deps.holder, verify_kind: "full", ok, at: deps.now().toISOString() });
  const signed = await sshSign({ keygen: deps.keygen, keyFile: deps.signingKey, namespace: ATTEST, bytes: Buffer.from(statement, "utf8"), env: deps.signEnv, timeoutMs: SIGN_TIMEOUT_MS });
  if (!signed.ok) throw new HolderError("sealed-holder-channel-failed", signed.started ? `ssh-keygen -Y sign of an attestation exited with ${String(signed.exit)}` : "ssh-keygen could not be started");
  return { statement, signature: signed.signature };
}

type Check = { ok: true } | { ok: false; alarm: VerifyAlarm } | { ok: "defer"; waiting: Waiting };
const failed = (alarm: VerifyAlarm): Check => ({ ok: false, alarm });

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
 * fails; then the signature by a signer of that epoch. Any failure is `sealed-dates-mismatch`.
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
  const verified = await verifyScopeStatement({ keygen: deps.keygen, instance: deps.instance, scope: task.scope }, epoch, DATES_NAMESPACE, { bytes, signature: dates.signature });
  return verified.ok ? { ok: true } : failed("sealed-dates-mismatch");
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
async function unwrap(deps: VerifyDeps, task: VerifyTask, blob: Buffer): Promise<Check> {
  const result = await deps.decrypt(blob, task.fields.size_bucket);
  if (!result.ok) return failed(result.code);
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
 * `sealed-blob-fields-changed`. A date pin is durable before the attestation is returned, so before it is sent (S4).
 */
export async function verifyTask(deps: VerifyDeps, task: VerifyTask): Promise<VerifyOutcome> {
  const fields = fieldsOf(task);
  const seen = deps.memory.checked.get(task.blob_sha256);
  if (seen !== undefined) {
    if (seen.fields === fields) return { action: "attest", body: seen.body, ok: seen.ok, alarm: null };
    return { action: "attest", body: await sign(deps, task, false), ok: false, alarm: "sealed-blob-fields-changed" };
  }
  const blob = Buffer.from(task.blob, "base64");
  const before = await beforeDecryption(deps, task, blob);
  if (before.check.ok === "defer") return { action: "defer", waiting: before.check.waiting };
  if (before.pin !== null) await deps.state.pinDates(before.pin);
  const check = before.check.ok ? await unwrap(deps, task, blob) : before.check;
  const ok = check.ok === true;
  const body = await sign(deps, task, ok);
  deps.memory.checked.set(task.blob_sha256, { fields, body, ok });
  return { action: "attest", body, ok, alarm: check.ok === false ? check.alarm : null };
}

const refKey = (ref: SkipRef): string => `${ref.scope}/${ref.sid}@${String(ref.n)}`;

/**
 * The blobs this process deferred, sent as `skip`; a ref goes once the pin of its scope reached the epoch it waits
 * for. In memory only: a restart forgets them and defers anew. At `MAX_SKIP_REFS` the holder asks no further.
 */
export class DeferredBlobs {
  private readonly waiting = new Map<string, { ref: SkipRef; waiting: Waiting }>();

  /** True when the ref was not deferred before. */
  add(ref: SkipRef, waiting: Waiting): boolean {
    const key = refKey(ref);
    const known = this.waiting.has(key);
    this.waiting.set(key, { ref, waiting });
    return !known;
  }

  release(state: Pick<OpenedState, "servedScopes" | "pinStore">): void {
    for (const [key, entry] of this.waiting) if (newestPin(state, entry.ref.scope, entry.waiting.tier) >= entry.waiting.epoch) this.waiting.delete(key);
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
  request: (method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal) => Promise<ChannelAnswer>;
  deferred: DeferredBlobs;
  /** Sends events at once (an alarm, the event of a deferred statement); content-free by their schema. */
  send: (events: readonly EventInput[]) => Promise<void>;
  /** Whether an alarm for this key was reported before in this process. */
  first: (key: string) => boolean;
  log: (event: string, fields: LogFields) => void;
  signal: AbortSignal;
}

/**
 * One round in the poll (4e-2): `verify` with the deferred refs as `skip`, one blob at a time, each attested before
 * the next is asked for; it ends at `204`, after `MAX_VERIFY_PER_ROUND` blobs or `VERIFY_ROUND_MS`, at a refused
 * attestation (the next round asks again), at 16 deferred refs and when the run ends.
 */
export async function verifyRound(round: VerifyRound): Promise<void> {
  const started = Date.now();
  for (let taken = 0; taken < MAX_VERIFY_PER_ROUND && Date.now() - started < VERIFY_ROUND_MS; taken += 1) {
    if (round.signal.aborted) return;
    round.deferred.release(round.deps.state);
    if (round.deferred.full) return;
    const answer = await round.request("GET", verifyPath(round.deferred.refs()), undefined, round.signal);
    if (answer.status === 204) return;
    if (answer.status !== 200) throw new HolderError("sealed-holder-channel-failed", `verify answered ${String(answer.status)}`);
    const parsed = VerifyTask.safeParse(answer.body);
    if (!parsed.success) throw new HolderError("sealed-holder-channel-failed", "the host's verify answer has another form");
    const task = parsed.data;
    const ref = { scope: task.scope, sid: task.sid, n: task.n };
    const outcome = await verifyTask(round.deps, task);
    if (outcome.action === "defer") {
      const added = round.deferred.add(ref, outcome.waiting);
      round.log("holder-verify-deferred", { tier: outcome.waiting.tier, epoch: outcome.waiting.epoch, dates: outcome.waiting.dates });
      if (added && outcome.waiting.dates) await round.send([{ code: "sealed-dates-pin-behind", scope: task.scope, ref: sealedRef(task.scope, task.sid, task.n) }]);
      continue;
    }
    if (outcome.alarm !== null && round.first(`${outcome.alarm} ${refKey(ref)}`)) await round.send([{ code: outcome.alarm, scope: task.scope, ref: sealedRef(task.scope, task.sid, task.n) }]);
    const posted = await round.request("POST", "/keyholder/v1/attestations", outcome.body, round.signal);
    if (posted.status !== 201 && posted.status !== 200) {
      const code = typeof posted.body === "object" && posted.body !== null && "error" in posted.body ? String(posted.body.error) : null;
      round.log("holder-attest-refused", { status: posted.status, code });
      return;
    }
  }
}
