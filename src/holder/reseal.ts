import { randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { checkBlobStructure } from "../sealed/blob-structure.js";
import { parseEnvelope } from "../sealed/envelope.js";
import { canonicalJson, encryptionRecipients, type PinnedEpoch } from "../sealed/chain.js";
import { RESEAL_BLOB_PATH, RESEAL_END, RESEAL_END_PATH, RESEAL_MAP, RESEAL_START, RESEAL_START_PATH, ResealAnswer, sha256Hex, type ResealItem } from "../sealed/channel.js";
import type { DatedVersion } from "../sealed/dates.js";
import { sshSign, type SshSignResult } from "../sealed/ssh-signature.js";
import type { StandardRecipientSet } from "../sealed/statements.js";
import { newDates, pinnedDates } from "./blob-checks.js";
import { RESEAL_ANSWER, type ChannelAnswer, type HolderClient } from "./client.js";
import { HolderError, type HolderConfig } from "./config.js";
import type { DecryptPort } from "./decrypt.js";
import type { EncryptPort } from "./encrypt.js";
import { checkChain, datedHash } from "./maps.js";
import type { ReleaseDecisions } from "./release.js";
import { signedSha256 } from "./revocations.js";
import type { OpenedState } from "./state.js";
import { readStops } from "./stop.js";

/**
 * The re-seal of the always-on holder (docs/architecture.md §16.14 4j, §16.19 4j-3): one run per call for the scope's
 * newest pinned standard epoch that names this holder as its always-on holder, only where the `release` block stands
 * (j9), only while `fresh` is false, no stop stands and `integrityGate()` answers `ok`. These are read again before every
 * blob; a change halts the run with `sealed-reseal-halted` and sends no end (S5). Each item runs in one turn of the
 * decisions' queue (j1, R13): blob hash, chain of maps, hash pin and date pin before the decryption (a mismatch is a skip
 * the host is told of, j4), then the own unwrap, the envelope bound to the item's scope, sid and version, the
 * encryption to the own pinned set, the plaintext zeroed, the
 * `SealedResealMap` signed with the `signing_key`, the hash pin followed through the serial writer and synced, and only
 * then the upload. The host's answer carries the next item. Requests go through the plain client, never the channel's
 * queue: a hello in that queue waits for a turn of the decisions' queue, which an item holds. No caller before 4j-4.
 */

type ResealNamespace = typeof RESEAL_START | typeof RESEAL_MAP | typeof RESEAL_END;
/** One `ssh-keygen -Y sign` with the holder's `signing_key` under a re-seal namespace; a test passes a double. */
export type ResealSignPort = (namespace: ResealNamespace, bytes: Buffer) => Promise<SshSignResult>;

const SIGN_TIMEOUT_MS = 15_000;

export function resealSigner(input: { keygen: string; signingKey: string; signEnv: { HOME: string; SSH_AUTH_SOCK?: string } }): ResealSignPort {
  return (namespace, bytes) => sshSign({ keygen: input.keygen, keyFile: input.signingKey, namespace, bytes, env: input.signEnv, timeoutMs: SIGN_TIMEOUT_MS });
}

export interface ResealDeps {
  /** `release` decides whether anything is re-sealed (j9); `integrity_gate` alone switches nothing on. */
  config: Pick<HolderConfig, "instance" | "holder" | "release" | "integrity_gate">;
  keygen: string;
  state: Pick<OpenedState, "dir" | "current" | "pinStore" | "hashPins" | "pinHash" | "datePins" | "pinDates">;
  /** The one decisions' queue of the process: each item is one `turn` (j1). */
  decisions: Pick<ReleaseDecisions, "turn">;
  /** `integrityGate()` of 16.16: only `ok` passes, `off` does not. */
  gate: () => Promise<"ok" | "off" | "refused" | "busy">;
  decrypt: DecryptPort;
  encrypt: EncryptPort;
  sign: ResealSignPort;
  /** The plain client (see above), not the channel's queue. */
  channel: Pick<HolderClient, "request" | "postFrame">;
  now: () => Date;
  /** The run's end: cuts a request, the decryption and the encryption. */
  signal?: AbortSignal;
  /** The wait before an upload is sent again after `503 keyholder-busy`; a test counts it. */
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** The wait after `503 keyholder-busy` on an upload, as after a denial of release (w8, `POLL_MS` of `run.ts`). */
export const BUSY_WAIT_MS = 60_000;

async function pauseFor(ms: number, signal?: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, signal === undefined ? {} : { signal });
  } catch (error) {
    if (!(error instanceof Error && error.name === "AbortError")) throw error;
  }
}

const busy = (answer: ChannelAnswer): boolean =>
  answer.status === 503 && typeof answer.body === "object" && answer.body !== null && "error" in answer.body && answer.body.error === "keyholder-busy";

/**
 * The upload of one frame (S1 of the 4j-4 security review, decided by the coordinator, 2026-11-18, option A): after
 * `503 keyholder-busy` the same signed frame again (the same map and blob, nothing encrypted or pinned anew) after
 * `BUSY_WAIT_MS`, until the run's end; any other answer as it is. The host stores the same map again as nothing
 * (`stored: false`) and answers with the next item, so a frame whose answer was lost counts as uploaded. The wait stays
 * in the item's turn (j1); before each further attempt stop, `fresh` and the gate are read anew, and a change halts
 * with its reason, nothing sent after it (option X of the coordinator, 2026-11-18).
 *
 * Since #417 (D462) `start`, a skip and `end` go the same way: a `503 keyholder-busy` is the channel check's answer
 * before any handler ran, so the host took nothing of the request, and the same statement goes again under a channel
 * message signed anew with a fresh nonce. The long poll goes beside the holder's one place and may meet these requests
 * at the host's check (decided by the coordinator for 0.1.0: taken as it is, the re-seal waits and goes on). `start`
 * and `end` wait outside the decisions' turn, and a skip too (`outsideTurn`); only the upload waits inside it, as
 * option X decided, and with it a gate read again there whose request met busy.
 */
async function sent(deps: ResealDeps, send: () => Promise<ChannelAnswer>): Promise<ChannelAnswer | { halted: HaltReason }> {
  const wait = deps.wait ?? pauseFor;
  for (;;) {
    const answer = await send();
    if (!busy(answer)) return answer;
    await wait(BUSY_WAIT_MS, deps.signal);
    if (runEnded(deps)) return { halted: "ended" };
    const halt = await cleared(deps);
    if (halt !== null) return { halted: halt };
  }
}

function upload(deps: ResealDeps, frame: Buffer): Promise<ChannelAnswer | { halted: HaltReason }> {
  return sent(deps, () => deps.channel.postFrame(RESEAL_BLOB_PATH, frame, deps.signal, RESEAL_ANSWER));
}

/** Why a run did not start or stopped: the switch, the state of S5, or what failed on the way. */
export type NotStarted = "release-off" | "unpinned" | "stopped" | "fresh" | "integrity";
export type HaltReason = "stopped" | "fresh" | "integrity" | "keygen" | "decrypt" | "encrypt" | "sign" | "host" | "ended";

/** A blob passed over and why; content-free (scope, sid, `n`, code), for the events of 4j-4. */
export interface Skipped {
  sid: string;
  n: number;
  code: string;
}

export type ResealReport =
  | { verdict: "off"; reason: NotStarted }
  /** The host refused the start: `409 sealed-reseal-not-pinned` while its sealing head is another epoch. */
  | { verdict: "refused"; status: number; code: string | null }
  | { verdict: "halted"; code: "sealed-reseal-halted"; reason: HaltReason; run: string; resealed: number; skipped: Skipped[] }
  /** The end is stored; `resealed` is the signed `count`, `skipped` the blobs passed over. */
  | { verdict: "ended"; run: string; resealed: number; skipped: Skipped[] };

/**
 * What one item did: re-sealed or skipped with the host's next answer, or a halt; or, met by `503 keyholder-busy` at
 * its gate or its skip, what is to happen again once `BUSY_WAIT_MS` passed outside the decisions' turn (#417, D462).
 */
type Settled = { done: "resealed" | "skipped"; skipped?: Skipped; answer: ResealAnswer } | { halted: HaltReason };
type Step = Settled | { again: "gate" } | { again: "skip"; code: string };

const RUN_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** A new run id in the form of `ResealRunId`. */
function runId(): string {
  return `rs-${Array.from({ length: 12 }, () => RUN_ALPHABET[randomInt(RUN_ALPHABET.length)] ?? "a").join("")}`;
}

/** The scope's newest pinned standard epoch, when it names this holder as its always-on holder; else null. */
function ownHead(deps: ResealDeps, scope: string): PinnedEpoch<StandardRecipientSet> | null {
  const head = deps.state.pinStore(scope).pinned().standard;
  const named = head?.set.recipients.some((recipient) => recipient.kind === "always-on" && recipient.holder === deps.config.holder);
  return head !== undefined && named === true ? head : null;
}

/** S5, read anew: a stop of `stop.d/` from disk, `fresh`, and the integrity gate; null while all three let it run. */
async function blocked(deps: ResealDeps): Promise<"stopped" | "fresh" | "integrity" | "busy" | null> {
  const stops = readStops(deps.state.dir);
  if (stops.unreadable || stops.stops.size > 0) return "stopped";
  if (deps.state.current().fresh) return "fresh";
  const gate = await deps.gate();
  if (gate === "ok") return null;
  return gate === "busy" ? "busy" : "integrity";
}

/**
 * S5 as `blocked` reads it, a gate whose request met `503 keyholder-busy` asked again after `BUSY_WAIT_MS`, as an upload
 * is (#417, D462); `ended` once the run's end came during a wait.
 */
async function cleared(deps: ResealDeps): Promise<"stopped" | "fresh" | "integrity" | "ended" | null> {
  const wait = deps.wait ?? pauseFor;
  for (;;) {
    const found = await blocked(deps);
    if (found !== "busy") return found;
    await wait(BUSY_WAIT_MS, deps.signal);
    if (runEnded(deps)) return "ended";
  }
}

interface Run {
  scope: string;
  id: string;
  head: PinnedEpoch<StandardRecipientSet>;
}

/** Signs `fields` as a statement of the run under `namespace`; null when `ssh-keygen` gave no signature. */
async function signed(deps: ResealDeps, namespace: ResealNamespace, fields: Record<string, unknown>): Promise<{ statement: string; signature: string } | null> {
  const statement = canonicalJson({ v: 1, instance: deps.config.instance, holder: deps.config.holder, ...fields });
  const result = await deps.sign(namespace, Buffer.from(statement, "utf8"));
  return result.ok ? { statement, signature: result.signature } : null;
}

/** The host's answer of `start` or `blob`, or null for any other status or form. */
function answerOf(answer: ChannelAnswer): ResealAnswer | null {
  if (answer.status !== 200 && answer.status !== 201) return null;
  const parsed = ResealAnswer.safeParse(answer.body);
  return parsed.success ? parsed.data : null;
}

/** The skip of `item` with `code` (j4): a `blob` post without an upload; the answer carries the next item. */
function skipRequest(deps: ResealDeps, run: Run, item: ResealItem, code: string): Promise<ChannelAnswer> {
  return deps.channel.request("POST", RESEAL_BLOB_PATH, { run: run.id, scope: run.scope, sid: item.sid, n: item.n, code }, deps.signal, RESEAL_ANSWER);
}

function skipStep(item: ResealItem, code: string, posted: ChannelAnswer): Settled {
  const answer = answerOf(posted);
  return answer === null ? { halted: "host" } : { done: "skipped", skipped: { sid: item.sid, n: item.n, code }, answer };
}

/** A skip in the item's turn, sent once: after busy it goes again outside the turn (`outsideTurn`). */
async function skip(deps: ResealDeps, run: Run, item: ResealItem, code: string): Promise<Step> {
  const posted = await skipRequest(deps, run, item, code);
  return busy(posted) ? { again: "skip", code } : skipStep(item, code, posted);
}

/**
 * After an item met busy at its gate or its skip, outside the decisions' turn, so a hello, a poll, an outcome and a
 * release do not wait behind it (S1 of the last review round of #422): `BUSY_WAIT_MS`, then stop, `fresh` and the gate
 * read anew as `cleared` does; then the skip again as `sent` sends, or null to take the same item in a new turn.
 */
async function outsideTurn(deps: ResealDeps, run: Run, item: ResealItem, step: Exclude<Step, Settled>): Promise<Settled | null> {
  await (deps.wait ?? pauseFor)(BUSY_WAIT_MS, deps.signal);
  if (runEnded(deps)) return { halted: "ended" };
  const halt = await cleared(deps);
  if (halt !== null) return { halted: halt };
  if (step.again === "gate") return null;
  const posted = await sent(deps, () => skipRequest(deps, run, item, step.code));
  return "halted" in posted ? posted : skipStep(item, step.code, posted);
}

/**
 * The checks before the decryption: the blob's own hash, the served chain of maps with its signatures (a chain that
 * does not hold is the hash pin's alarm, as on release), the hash pin on that chain (16.6), then the date pin of S11 or,
 * for a version not pinned, a new `SealedDates` as in 4e-1b, pinned before the decryption. A code to skip with, a halt,
 * or the hash pin to follow from.
 */
async function beforeDecryption(deps: ResealDeps, run: Run, item: ResealItem, blob: Buffer): Promise<{ skip: string } | { halted: HaltReason } | { from: string | null }> {
  if (sha256Hex(blob) !== item.blob_sha256) return { skip: "sealed-blob-mismatch" };
  const version = { instance: deps.config.instance, scope: run.scope, sid: item.sid, n: item.n };
  const chain = await checkChain({ keygen: deps.keygen, store: deps.state.pinStore(run.scope), version, served: item.blob_sha256, maps: item.maps });
  if (chain.ok === "retry") return { halted: "keygen" };
  if (!chain.ok) return { skip: "sealed-release-hash-pin" };
  const same = (known: { scope: string; sid: string; n: number }): boolean => known.scope === run.scope && known.sid === item.sid && known.n === item.n;
  const pin = deps.state.hashPins().find(same);
  if (pin !== undefined && !chain.hashes.includes(pin.sha256)) return { skip: "sealed-release-hash-pin" };
  const dated: DatedVersion = { ...version, blobSha256: datedHash(item.dates, item.blob_sha256, chain.hashes), validUntil: item.valid_until, documentDate: item.document_date };
  const datePin = deps.state.datePins().find(same);
  if (datePin !== undefined) return pinnedDates(dated, item.dates, datePin) ? { from: pin?.sha256 ?? null } : { skip: "sealed-dates-mismatch" };
  if (item.dates !== null) {
    const set = deps.state.pinStore(run.scope).history("standard").find((known) => known.set.epoch === item.epoch)?.set;
    if (set === undefined) return { skip: "sealed-release-set-unpinned" };
    // As in verify (S5 of 4e-1b): the set the host names by `item.epoch` counts for the statement only once the blob
    // passes the structural check against it, so a host cannot pick an epoch of a lower strict floor for an old blob.
    if (!checkBlobStructure(blob, set).ok) return { skip: "sealed-blob-structure" };
    const checked = await newDates({ keygen: deps.keygen, instance: deps.config.instance, state: deps.state }, dated, set, item.dates);
    if (checked.ok === "retry") return { halted: "keygen" };
    if (checked.ok === "defer") return { skip: "sealed-dates-pin-behind" };
    if (!checked.ok) return { skip: "sealed-dates-mismatch" };
    await deps.state.pinDates({ scope: run.scope, sid: item.sid, n: item.n, sha256: signedSha256(item.dates.statement) });
  }
  return { from: pin?.sha256 ?? null };
}

/** A call, not the property: the run's end may come while a port works, and the check after it must read it anew. */
const runEnded = (deps: ResealDeps): boolean => deps.signal?.aborted === true;

/**
 * The envelope names the item's scope, sid and version (16.6 "Scope", as on release and verify): otherwise the host
 * offered a blob of another entry or scope under this item, and its value must not reach the recipients of this one.
 */
function envelopeBinds(plain: Buffer, item: ResealItem): boolean {
  const parsed = parseEnvelope(plain);
  return parsed.ok && parsed.envelope.scope === item.scope && parsed.envelope.sid === item.sid && parsed.envelope.version === item.n;
}

/**
 * The own unwrap, the envelope's binding and the encryption to the run's set; the plaintext is zeroed whatever the
 * outcome. A failure after the run's end aborted is the run's end, not a failure of the port.
 */
async function resealed(deps: ResealDeps, run: Run, item: ResealItem, blob: Buffer): Promise<{ blob: Buffer } | { skip: string } | { halted: HaltReason }> {
  // The padded plaintext of an age file is shorter than the file, so the blob's length bounds it.
  const opened = await deps.decrypt(blob, blob.length, deps.signal);
  if (runEnded(deps)) {
    if (opened.ok) opened.plain.fill(0);
    return { halted: "ended" };
  }
  if (!opened.ok) return opened.code === "sealed-blob-decrypt-transient" ? { halted: "decrypt" } : { skip: opened.code };
  try {
    if (!envelopeBinds(opened.plain, item)) return { skip: "sealed-release-envelope" };
    const encrypted = await deps.encrypt(opened.plain, encryptionRecipients(run.head), deps.signal);
    if (runEnded(deps)) return { halted: "ended" };
    return encrypted.ok ? { blob: encrypted.blob } : { halted: "encrypt" };
  } finally {
    opened.plain.fill(0);
  }
}

/**
 * One item in its turn of the decisions' queue (j1, R13). The gate is asked once: a gate whose request met busy gives
 * the turn back, and the item waits outside it (`outsideTurn`), never inside, where a hello's head, the poll's and every
 * release wait for the turn.
 */
async function oneItem(deps: ResealDeps, run: Run, item: ResealItem): Promise<Step> {
  const halt = await blocked(deps);
  if (halt === "busy") return { again: "gate" };
  if (halt !== null) return { halted: halt };
  if (item.scope !== run.scope) return { halted: "host" };
  const old = Buffer.from(item.blob, "base64");
  const checked = await beforeDecryption(deps, run, item, old);
  if ("halted" in checked) return checked;
  if ("skip" in checked) return skip(deps, run, item, checked.skip);
  const done = await resealed(deps, run, item, old);
  if ("halted" in done) return done;
  if ("skip" in done) return skip(deps, run, item, done.skip);
  const newSha256 = sha256Hex(done.blob);
  const map = await signed(deps, RESEAL_MAP, { scope: run.scope, run: run.id, sid: item.sid, n: item.n, old_sha256: item.blob_sha256, new_sha256: newSha256, at: deps.now().toISOString() });
  if (map === null) return { halted: "sign" };
  // The pin follows before anything leaves (16.6, 16.14 4j): once the host can serve the new blob, the old one is refused.
  if (checked.from !== null) await deps.state.pinHash({ scope: run.scope, sid: item.sid, n: item.n, sha256: newSha256 }, checked.from);
  const frame = Buffer.concat([Buffer.from(JSON.stringify(map), "utf8"), Buffer.from("\n", "utf8"), done.blob]);
  const sent = await upload(deps, frame);
  if ("halted" in sent) return sent;
  const answer = answerOf(sent);
  return answer === null ? { halted: "host" } : { done: "resealed", answer };
}

/** Starts the run: the signed `SealedResealStart` for the own head; the host's answer, or how it refused. */
async function started(deps: ResealDeps, run: Run): Promise<ResealAnswer | { refused: ChannelAnswer } | { halted: HaltReason }> {
  const start = await signed(deps, RESEAL_START, { scope: run.scope, run: run.id, tier: "standard", epoch: run.head.set.epoch, set_sha256: run.head.sha256, started_at: deps.now().toISOString() });
  if (start === null) return { halted: "sign" };
  const answer = await sent(deps, () => deps.channel.request("POST", RESEAL_START_PATH, start, deps.signal, RESEAL_ANSWER));
  if ("halted" in answer) return answer;
  return answerOf(answer) ?? { refused: answer };
}

function refusedCode(body: unknown): string | null {
  return typeof body === "object" && body !== null && "error" in body && typeof body.error === "string" ? body.error : null;
}

/**
 * One run of `scope` (16.19 4j-3, j6: the caller of 4j-4 calls it at the start and after each pin of a standard epoch).
 * A channel failure (`HolderError` `sealed-holder-channel-failed`) halts the run with `host`, the run's end
 * (`sealed-holder-run-ended`) with `ended`; the run then stays on the host without an end, and the next run takes what
 * is left (j6). Any other error is thrown to the caller (a write of the state, `sealed-hash-pin-conflict`), which 4j-4
 * must catch.
 */
export async function resealScope(deps: ResealDeps, scope: string): Promise<ResealReport> {
  if (deps.config.release === undefined) return { verdict: "off", reason: "release-off" };
  const head = ownHead(deps, scope);
  if (head === null) return { verdict: "off", reason: "unpinned" };
  const before = await cleared(deps);
  // The run's end while the gate waited before a run began: nothing started, so nothing to report (as `runOnce` reads it).
  if (before === "ended") throw new HolderError("sealed-holder-run-ended", "the run ended");
  if (before !== null) return { verdict: "off", reason: before };
  const run: Run = { scope, id: runId(), head };
  let resealedCount = 0;
  const skipped: Skipped[] = [];
  const halted = (reason: HaltReason): ResealReport => ({ verdict: "halted", code: "sealed-reseal-halted", reason, run: run.id, resealed: resealedCount, skipped });
  try {
    const first = await started(deps, run);
    if ("halted" in first) return halted(first.halted);
    if ("refused" in first) return { verdict: "refused", status: first.refused.status, code: refusedCode(first.refused.body) };
    for (let next = first.next; next !== null; ) {
      const item = next;
      const inTurn = await deps.decisions.turn(() => oneItem(deps, run, item));
      const step = "again" in inTurn ? await outsideTurn(deps, run, item, inTurn) : inTurn;
      // The gate met busy: the same item in a new turn.
      if (step === null) continue;
      if ("halted" in step) return halted(step.halted);
      if (step.done === "resealed") resealedCount += 1;
      if (step.skipped !== undefined) skipped.push(step.skipped);
      next = step.answer.next;
    }
    const end = await signed(deps, RESEAL_END, { scope, run: run.id, count: resealedCount, ended_at: deps.now().toISOString() });
    if (end === null) return halted("sign");
    const ended = await sent(deps, () => deps.channel.request("POST", RESEAL_END_PATH, end, deps.signal));
    if ("halted" in ended) return halted(ended.halted);
    if (ended.status !== 200 && ended.status !== 201) return halted("host");
    return { verdict: "ended", run: run.id, resealed: resealedCount, skipped };
  } catch (error) {
    if (error instanceof HolderError && error.code === "sealed-holder-channel-failed") return halted("host");
    if (error instanceof HolderError && error.code === "sealed-holder-run-ended") return halted("ended");
    throw error;
  }
}
