import { createHash } from "node:crypto";
import type { z } from "zod";
import { checkBlobStructure } from "../sealed/blob-structure.js";
import { blobTierAllowed, canonicalJson, FUTURE_SKEW_MS, parseSignedStatement, verifyScopeStatement, type SealedContext, type SignedBytes } from "../sealed/chain.js";
import { sha256Hex, type ReleaseTask } from "../sealed/channel.js";
import type { DatedVersion } from "../sealed/dates.js";
import { VALUE_BUCKET, type SealedEnvelope } from "../sealed/envelope.js";
import { operationLifetime, revocationState, verifyOperation } from "../sealed/operation.js";
import { SEALED_REF } from "../sealed/ref.js";
import { SealedScopeName, SealedSid, type JournalHead, type RecipientSet, type ReleaseReason, type SealedOperation, type SealedStatementOf, type StrictRecipientSet } from "../sealed/statements.js";
import { envelopeOf, newDates, passingSshFailure, pinnedDates, withPlaintext } from "./blob-checks.js";
import { HolderError, type ReleaseBlock } from "./config.js";
import type { DecryptCode, DecryptPort } from "./decrypt.js";
import { MAX_ALARM_KEYS } from "./events.js";
import { checkChain, datedHash, VerifiedMaps } from "./maps.js";
import { precheck, REVOKE_NAMESPACE, servedStrict, signedSha256, type HeldRevocations, type Prechecked, type VerifyPort } from "./revocations.js";
import { SerialWriter, type DatePin, type OpenedState, type ReleaseCommit } from "./state.js";
import { readStops } from "./stop.js";

/**
 * The release of the always-on holder (docs/architecture.md §16.14 4i, §16.18 4i-2, 4i-3): one decision at a time per
 * process (B1), every step on the holder's own durable state, the first failure answers. The host's request is its word
 * only: `op`, `ref`, `n`, requester and sink are checked against the signed operation the request carries verbatim, the
 * content against the signer's `SealedConfirm` it carries and the holder's own pins. A denial from the step after the
 * operation verified on, up to the journal line, is journaled (a1 of 16.18), within a bound per operation and code in
 * 24 hours and one summary line beyond it; a code outside `RESERVED_CODES` also within one of two pots of
 * `POT_LINES_PER_OP`. Any other denial before the line is kept in a bounded memory of the process, so the same release
 * id gets the same answer without a new check. A failure after the line (the decryption, the envelope) is never
 * journaled as a denial: the release id holds its `release` line.
 */

const DAY_MS = 24 * 60 * 60_000;

/**
 * The most revocations of one request checked by `ssh-keygen` in one decision. A request carries the revocations of
 * its own operation only (a8 of 16.17; from PR 8 also those of its sid), which are a few; 16 is a quarter of
 * `RELAY_VERIFY_PER_ROUND`, so a decision spawns at most what a quarter of a relay round does, and more denies.
 */
export const REQUEST_VERIFY_LIMIT = 16;

/**
 * Journaled denials per operation, code and 24 hours for a code of `HOST_CAUSED` (S1 of the 4i-2 review). An honest
 * operation meets such a denial only now and then, so 8 show the operator every such pattern in the journal, while a
 * host that sends one signed operation again and again under new release ids adds at most 9 lines a day per code (the
 * 9th is the summary line). Beyond them a denial goes to the memory only.
 */
export const DENIED_LINES_PER_OP = 8;

/**
 * The denials a host can cause with a fitting signed operation and that show no state of the holder: a wrong ref,
 * requester or sink, an operation out of its time or older than the state, a revocation of the request its check gave
 * no verdict for (the request's revocations are the host's unsigned word), and the sinks `restore` and `display`, which
 * the always-on holder always refuses (S1 of the security review of the fix round). From 4i-3: a confirmation missing,
 * not the request's, of another subject than the signed ref entry's, not signed by the pinned strict epoch, without a
 * verdict of its check or dated beyond the clock plus 5 minutes; a label other than the operation's; a blob of a standard epoch the holder has not pinned (an honest
 * host may run ahead); a `SealedDates` whose check gave no verdict. From 4i-4c: an `endpoint:<id>` sink the operation
 * names and `release.endpoints` does not (the host chooses the sink among the operation's). From #417 (D462): a request
 * past its `expires_at` at the journal line, since the host sets `expires_at` and chooses when it hands the request;
 * `sealed-operation-expired` was here already, also for the journal line: the host chooses when it sends an operation
 * past its signed `not_after`. Another `op` is not here: it is denied before the operation verified and never journaled.
 */
const HOST_CAUSED: ReadonlySet<string> = new Set([
  "sealed-release-ref",
  "sealed-release-requester",
  "sealed-release-sink",
  "sealed-release-endpoint-unlisted",
  "sealed-operation-lifetime",
  "sealed-operation-expired",
  "sealed-release-expired",
  "sealed-operation-before-state",
  "sealed-release-revocation-unverified",
  "sealed-release-restore",
  "sealed-release-display",
  "sealed-release-unconfirmed",
  "sealed-release-confirm-unverified",
  "sealed-release-confirm-future",
  "sealed-release-confirm-subject",
  "sealed-release-label",
  "sealed-release-set-unpinned",
  "sealed-release-dates-unverified",
]);

/**
 * Journaled denials per operation, code and 24 hours for the other bounded codes, a spent cap or `max_releases`. Such a
 * denial repeats for every request while the cap stands, so 32 show it with room to spare; then one summary line.
 */
export const HOLDER_DENIED_LINES_PER_OP = 32;

const RESERVED = [
  "sealed-release-revoked",
  "sealed-release-locked",
  "sealed-release-deleted",
  "sealed-integrity-gate",
  "sealed-integrity-gate-off",
  "sealed-blob-floor",
  "sealed-holder-stop",
  "sealed-holder-fresh",
  "sealed-holder-fresh-unlisted",
  "sealed-release-confirm-older",
  "sealed-release-hash-pin",
  "sealed-release-rollback",
  "sealed-blob-mismatch",
  "sealed-blob-structure",
  "sealed-dates-mismatch",
  "sealed-dates-pin-behind",
] as const;

/** A code of the class `RESERVED_CODES`; the only codes a journaled denial may carry an alarm with. */
export type ReservedCode = (typeof RESERVED)[number];

/**
 * The codes of revocations, the gate and the floor, and of a stop, `fresh` and a missing list, which show the holder's
 * state and which the host cannot steer, and every code a denial before the journal line carries an alarm with. From
 * 4i-3: a confirmation older than one the holder saw and a lower `n` for an unversioned ref (a step back against the
 * holder's own state), and the alarms of the hash pin, the blob's hash and structure and the date pin. They form a class
 * of their own (decided by the orchestrator, 2026-11-18): `RESERVED_LINES_PER_OP` per operation and code in 24 hours,
 * then one summary line, and no share in a pot of `POT_LINES_PER_OP`, so no other denial can use up their room. The set
 * is fixed, so an operation has at most 2 × 65 + 11 × 16 = 306 `denied` lines in 24 hours.
 */
export const RESERVED_CODES: ReadonlySet<string> = new Set<string>(RESERVED);

/** Journaled lines per operation, code and 24 hours of the class `RESERVED_CODES`; an alarm itself goes out each time. */
export const RESERVED_LINES_PER_OP = 10;

/**
 * Journaled lines per operation and 24 hours of each of two pots, the code summary lines included: the codes of
 * `HOST_CAUSED`, and the caps and `max_releases`, so host-caused lines never take the room of the caps (decision a of
 * the orchestrator, 2026-11-18). A full pot journals its one pot summary line beyond the 64, then nothing.
 */
export const POT_LINES_PER_OP = 64;

/** The code of the one line per operation, code and window that says further denials of `code` went unjournaled. */
export const suppressedCode = (code: string): string => `${code}-suppressed`;

/** The pot summary lines: further denials of the pot went unjournaled. */
export const HOST_POT_SUPPRESSED = "sealed-release-host-denials-suppressed";
export const HOLDER_POT_SUPPRESSED = "sealed-release-holder-denials-suppressed";

const withSummaries = (codes: ReadonlySet<string>): ReadonlySet<string> => new Set([...codes].flatMap((code) => [code, suppressedCode(code)]));
const HOST_POT = withSummaries(HOST_CAUSED);
const RESERVED_CLASS = withSummaries(RESERVED_CODES);
const POT_SUMMARIES: ReadonlySet<string> = new Set([HOST_POT_SUPPRESSED, HOLDER_POT_SUPPRESSED]);

/** Release ids whose denial the memory keeps, the bound of the events' alarm keys; the least recently used goes first. */
export const DENIAL_MEMORY = MAX_ALARM_KEYS;

/** Verified operations kept per process, so a flood of one operation spawns its `ssh-keygen` once. */
export const VERIFIED_OPERATIONS = 64;

/** Verified confirmations kept per process, as operations are, so a flood of one confirmation spawns its `ssh-keygen` once. */
export const VERIFIED_CONFIRMATIONS = 64;

export type Reason = z.infer<typeof ReleaseReason>;

export interface DecisionDeps {
  instance: string;
  keygen: string;
  state: Pick<OpenedState, "dir" | "current" | "pinStore" | "servedScopes" | "journal" | "appendJournal" | "hashPins" | "highestN" | "confirmAt" | "datePins" | "commitRelease">;
  held: Pick<HeldRevocations, "has" | "statementsOf">;
  caps: ReleaseBlock["caps"];
  /** `release.endpoints` of the holder file: an `endpoint:<id>` sink outside it is denied before the journal line (4i-4c). */
  endpoints: ReleaseBlock["endpoints"];
  /** Checks a revocation the request carries and this holder does not hold yet. */
  verifyRevocation: VerifyPort;
  /** Whether `scope` has its stored list for the current `state_id` (V1, `unlistedScopes`). */
  listed: (scope: string) => Promise<boolean>;
  /** `integrityGate()` of 16.16: a check anew before each release. */
  gate: () => Promise<"ok" | "off" | "refused" | "busy">;
  now: () => Date;
  /** `verifyOperation` of `src/sealed/operation.ts`; a test counts its calls. */
  verifyOperation?: typeof verifyOperation;
  /** The own unwrap of 4e-2 (`ageDecrypter`); called only after the `release` line is synced. */
  decrypt: DecryptPort;
}

const CONFIRM_NAMESPACE = "groundnote-sealed-confirm";

type OperationRef = SealedOperation["refs"][number];
type Revocation = SealedStatementOf<typeof REVOKE_NAMESPACE>;
type Confirmation = SealedStatementOf<typeof CONFIRM_NAMESPACE>;

/** The alarms of a failure after the journal line, which is never journaled as a denial. */
export type AfterLineAlarm = Exclude<DecryptCode, "sealed-blob-decrypt-transient"> | "envelope-mismatch";

export interface Denied {
  verdict: "denied";
  reason: Reason;
  code: string;
  alarm: ReservedCode | AfterLineAlarm | null;
  /**
   * Set on a denial the memory kept: scope, `op` and `ref` of the request that was checked. The memory answers by release
   * id before any check, so a later request with the same id may name others; its events take these (S1 of the 4i-6b
   * security review).
   */
  checked?: DeniedPlace;
}

/** Where a denial was decided: the checked request's scope, `op` and `ref`. */
export type DeniedPlace = Pick<ReleaseTask, "scope" | "op" | "ref">;
/** Every step up to the kind floor passed: the operation, its ref entry, the strict epoch and the request's revocations. */
export interface Passed {
  verdict: "pass";
  operation: SealedOperation;
  entry: OperationRef;
  strict: StrictRecipientSet;
  /** The revocations of the request that verified; read again with the held ones before the journal line (T3). */
  revocations: readonly Revocation[];
}
type Decision = Denied | Passed;

/** The journal line stands and `handOver` had the value; `handed` is what it answered. */
export interface Released<T> {
  verdict: "released";
  handed: T;
}

/** The kind of the signed ref entry, which the sink `endpoint` names in its body (4i-4c); `ReleaseTask` carries none. */
export type ReleasedKind = OperationRef["kind"];

/** The sink: the value, zeroed by `release` once this returns or throws, and the kind of the signed ref entry. */
export type HandOver<T> = (value: Buffer, kind: ReleasedKind) => Promise<T>;

/**
 * What one release decided, for its outcome (16.18 4i-4b): `released` once the value is open, or the denial; `journaled`
 * when this decision wrote the line of `task.release_id` (a `release` line, or a `denied` line within its bound), never
 * for a release id journaled before it (`replay`).
 */
export interface Decided {
  task: ReleaseTask;
  verdict: Denied | { verdict: "released" };
  journaled: boolean;
}

/** Records the outcome of a decision in the decision's turn of the queue, before the next decision writes a line. */
export type RecordOutcome = (decided: Decided) => Promise<void>;

/** A denial before the journal line; one with an alarm carries a reserved code, so the compiler keeps the bound (R22). */
function deny(reason: Reason, code: string): Denied;
function deny(reason: Reason, code: ReservedCode, alarm: ReservedCode): Denied;
function deny(reason: Reason, code: string, alarm: ReservedCode | null = null): Denied {
  return { verdict: "denied", reason, code, alarm };
}

function isDenied(result: unknown): result is Denied {
  return typeof result === "object" && result !== null && "verdict" in result && result.verdict === "denied";
}

/** A failure after the journal line: the release id is spent, the answer is a denial with its reason. */
const afterLine = (reason: Reason, code: string, alarm: AfterLineAlarm | null): Denied => ({ verdict: "denied", reason, code, alarm });

/** A map that keeps at most `limit` entries, the least recently used going first. */
class Recent<V> {
  private readonly entries = new Map<string, V>();

  constructor(private readonly limit: number) {}

  get(key: string): V | undefined {
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: string, value: V): void {
    this.entries.delete(key);
    this.entries.set(key, value);
    const oldest = this.entries.keys().next();
    if (this.entries.size > this.limit && oldest.done !== true) this.entries.delete(oldest.value);
  }
}

/** The states a `ReleaseDecisions` was made for in this process. */
const decided = new WeakSet<object>();

/**
 * The decisions of one holder process. Its queue is its own `SerialWriter`, never the state's writer (S3 of the 4i-2
 * review): a decision waits for state writes through `state.writer`, so sharing one queue would stall it on itself.
 * 4j's re-seal runs its blobs through `turn` of the same instance, one turn per item (R13, j1 of 16.19): a turn that
 * takes no `ReleaseTask` and writes no journal line. One instance per `OpenedState` (16.18 4i-6a, w3): a second queue
 * would let two decisions run at once; one process holds the lock of one `state_dir`, so this is one per process.
 */
export class ReleaseDecisions {
  private readonly queue = new SerialWriter();
  private readonly denied = new Recent<Denied>(DENIAL_MEMORY);
  private readonly operations = new Recent<SealedOperation>(VERIFIED_OPERATIONS);
  private readonly confirmations = new Recent<true>(VERIFIED_CONFIRMATIONS);
  private readonly maps = new VerifiedMaps();

  constructor(private readonly deps: DecisionDeps) {
    if (decided.has(deps.state)) throw new HolderError("sealed-holder-release-twice", "a second ReleaseDecisions for the same state");
    decided.add(deps.state);
  }

  /**
   * The whole release of `task` (16.18 4i-3): the steps of 4i-2, the content checks, the state changes and the
   * `release` line, the decryption and `record` with the outcome (4i-4b), all in one turn of the queue, so outcomes are
   * recorded in the journal's order; then `handOver` (the sink of 4i-4) gets the value outside the turn, and its buffer
   * is zeroed once `handOver` returns or throws. A `record` that throws leaves the value with nobody: it is zeroed and
   * the error goes to the caller, while the line stands (a repeat is `replay`). No caller outside the tests before 4i-6.
   */
  async release<T>(task: ReleaseTask, handOver: HandOver<T>, record: RecordOutcome): Promise<Denied | Released<T>> {
    const zero = (result: Denied | Opened): void => {
      if (result.verdict === "opened") result.value.fill(0);
    };
    const opened = await this.queue.run(() => this.inTurn(task, (passed) => this.content(task, passed), record, zero));
    if (opened.verdict === "denied") return opened;
    try {
      return { verdict: "released", handed: await handOver(opened.value, opened.kind) };
    } finally {
      opened.value.fill(0);
    }
  }

  /**
   * Decides `task` in the queue: the steps of 4i-2, then `after` with the passed decision in the same turn of the queue,
   * so the steps of 4i-3 and the journal line come before the next decision starts (B1); `record` gets the outcome in
   * that turn, as for `release`, so a journaled `denied` line never goes without its outcome (j1 of 16.19).
   */
  decide<T>(task: ReleaseTask, after: (passed: Passed) => Promise<Denied | T>, record: RecordOutcome): Promise<Denied | T> {
    return this.queue.run(() => this.inTurn(task, after, record));
  }

  /**
   * One turn of the decisions' queue for work that is no release (the re-seal of 4j, one turn per item, R13): it takes
   * no `ReleaseTask`, writes no journal line and records no outcome; a decision never runs beside it.
   */
  turn<T>(work: () => Promise<T>): Promise<T> {
    return this.queue.run(work);
  }

  /**
   * The journal's head with the `state_id` for a hello or a poll, read in a turn of the queue (decision (a) of the 4i-4a
   * security round, 2026-11-18): a release in flight has written its line and recorded its outcome first, so no hello or
   * poll carries a head below an outcome made already, which the host would mark as a step back (fail-closed).
   */
  head(): Promise<JournalHead> {
    return this.queue.run(() => ({ state_id: this.deps.state.current().state_id, ...this.deps.state.journal().head() }));
  }

  /**
   * One decision in the queue's turn and `record` with its outcome (4i-4b, j1): the one place that tells whether this
   * decision wrote the line of `task.release_id`. A `record` that throws hands the result to `lost` first (the value of
   * a release is zeroed there), then the error goes to the caller, while the line stands (a repeat is `replay`).
   */
  private async inTurn<T>(task: ReleaseTask, after: (passed: Passed) => Promise<Denied | T>, record: RecordOutcome, lost?: (result: Denied | T) => void): Promise<Denied | T> {
    const before = this.deps.state.journal().has(task.release_id);
    const result = await this.decided(task, after);
    const journaled = !before && this.deps.state.journal().has(task.release_id);
    try {
      await record({ task, verdict: isDenied(result) ? result : { verdict: "released" }, journaled });
    } catch (error) {
      lost?.(result);
      throw error;
    }
    return result;
  }

  private async decided<T>(task: ReleaseTask, after: (passed: Passed) => Promise<Denied | T>): Promise<Denied | T> {
    const remembered = this.denied.get(task.release_id);
    if (remembered !== undefined) return remembered;
    const decision = await this.upToFloor(task);
    return decision.verdict === "pass" ? after(decision) : decision;
  }

  private async upToFloor(task: ReleaseTask): Promise<Decision> {
    const before = beforeOperation(this.deps, task);
    if (before !== null) return this.unjournaled(task, before);
    const pending = pendingRevocations(this.deps, task);
    if (!Array.isArray(pending)) return this.unjournaled(task, pending);
    const verified = await this.verifiedOperation(task);
    if (verified.verdict === "denied") return this.unjournaled(task, verified);
    const later = await afterOperation(this.deps, task, verified, pending);
    return later.verdict === "pass" ? later : this.journaled(task, later);
  }

  /** A denial after the operation verified and before the journal line: journaled within its bound, else remembered. */
  private async journaled(task: ReleaseTask, denied: Denied): Promise<Denied> {
    const code = this.journalCode(task, denied);
    if (code === null) return this.unjournaled(task, denied);
    const journaled = await this.deps.state.appendJournal({ ...lineOf(this.deps, task), kind: "denied", reason: denied.reason, code });
    return journaled ? denied : deny("replay", "sealed-release-replay");
  }

  /**
   * The steps of 4i-3 after the kind floor: the content checks, then in one turn of the state's writer the stops and
   * revocations read again (T3), the state changes and the `release` line, then the decryption and the envelope.
   */
  private async content(task: ReleaseTask, passed: Passed): Promise<Denied | Opened> {
    const checked = await this.beforeLine(task, passed);
    if ("verdict" in checked) return this.journaled(task, checked);
    const committed = await this.deps.state.commitRelease(checked.commit, () => lateDenial(this.deps, task, passed, checked.dated));
    if ("guarded" in committed) return this.journaled(task, committed.guarded);
    // The release id is journaled already: never a second decryption (condition from 4i-1).
    if (!committed.journaled) return deny("replay", "sealed-release-replay");
    return opened(this.deps, task, passed, checked);
  }

  /** The content checks in the order of 4i-3, each before the journal line, so a denial spends neither count nor cap. */
  private async beforeLine(task: ReleaseTask, passed: Passed): Promise<Denied | Checked> {
    const confirm = await this.confirmation(task, passed);
    if ("verdict" in confirm) return confirm;
    const hashes = await this.chain(task, confirm);
    if ("verdict" in hashes) return hashes;
    const blob = Buffer.from(task.blob, "base64");
    const pinned = hashDenial(this.deps, task, passed, blob, hashes);
    if ("verdict" in pinned) return pinned;
    const datedSha = datedHash(task.dates, task.blob_sha256, hashes);
    const dated = await datesAndSet(this.deps, task, datedSha);
    if ("verdict" in dated) return dated;
    const structure = checkBlobStructure(blob, dated.set);
    if (!structure.ok) return deny("blob-mismatch", "sealed-blob-structure", "sealed-blob-structure");
    const version = { scope: task.scope, sid: sidOf(task), n: task.n };
    const commit: ReleaseCommit = {
      hashPin: { ...version, sha256: task.blob_sha256 },
      hashPinFrom: pinned.from,
      highestN: version,
      confirmAt: { ...version, at: confirm.at },
      datePin: dated.datePin,
      line: { ...lineOf(this.deps, task), kind: "release" },
    };
    return { commit, blob, confirm, dated: datedSha };
  }

  /**
   * The served chain of maps (16.19 4j-2), walked only once the confirmation verified, so a host without one spawns
   * nothing for maps: the confirmation's hash must reach the served hash through it (a confirmation carries over only
   * through the map, Q13), else it confirms another blob (`unconfirmed`, as before 4j). A chain that does not hold (a
   * missing, foreign or not holder-signed map) is a hash the host maps without the holder: `sealed-release-hash-pin`
   * with its alarm (16.6). An `ssh-keygen` that could not be started gives no verdict, as for the confirmation.
   */
  private async chain(task: ReleaseTask, confirm: Confirmation): Promise<Denied | readonly string[]> {
    const version = { instance: this.deps.instance, scope: task.scope, sid: sidOf(task), n: task.n };
    const checked = await checkChain({ keygen: this.deps.keygen, store: this.deps.state.pinStore(task.scope), version, served: task.blob_sha256, maps: task.maps, verified: this.maps });
    if (checked.ok === "retry") return deny("unconfirmed", "sealed-release-confirm-unverified");
    if (!checked.ok) return deny("blob-mismatch", "sealed-release-hash-pin", "sealed-release-hash-pin");
    return checked.hashes.includes(confirm.blob_sha256) ? checked.hashes : deny("unconfirmed", "sealed-release-unconfirmed");
  }

  /**
   * A signer's `SealedConfirm` of exactly this version (`unconfirmed`), dated no later than the clock plus 5 minutes,
   * signed by the pinned current strict epoch of the scope; then its label against the operation's signed one and its
   * `at` against the greatest the holder saw (`label-mismatch`, 16.8). Its blob is the served one or one the chain leads
   * from (`chain`, 16.19 4j-2). A verified confirmation is kept by its bytes, signature and the signers, as an operation is.
   */
  private async confirmation(task: ReleaseTask, passed: Passed): Promise<Denied | Confirmation> {
    if (task.confirmation === null) return deny("unconfirmed", "sealed-release-unconfirmed");
    const bytes = Buffer.from(task.confirmation.statement, "utf8");
    const parsed = parseSignedStatement(CONFIRM_NAMESPACE, bytes);
    if (!parsed.ok) return deny("unconfirmed", "sealed-release-unconfirmed");
    const confirm = parsed.statement;
    const version = { scope: task.scope, sid: sidOf(task), n: task.n };
    if (confirm.instance !== this.deps.instance || confirm.scope !== version.scope || confirm.sid !== version.sid || confirm.n !== version.n) return deny("unconfirmed", "sealed-release-unconfirmed");
    if (Date.parse(confirm.at) > this.deps.now().getTime() + FUTURE_SKEW_MS) return deny("unconfirmed", "sealed-release-confirm-future");
    // A confirmation of another subject confirms nothing the operation names (S1 of the 4i-3 security review).
    if (canonicalJson(confirm.subject) !== canonicalJson(passed.entry.subject)) return deny("unconfirmed", "sealed-release-confirm-subject");
    const key = createHash("sha256").update(JSON.stringify([task.scope, task.confirmation.statement, task.confirmation.signature, passed.strict.signers])).digest("hex");
    if (this.confirmations.get(key) === undefined) {
      const refused = await confirmSignatureDenial(this.deps, task, passed, { bytes, signature: task.confirmation.signature });
      if (refused !== null) return refused;
      this.confirmations.set(key, true);
    }
    if (confirm.subject_label !== passed.entry.subject_label) return deny("label-mismatch", "sealed-release-label");
    const seen = this.deps.state.confirmAt().find((known) => known.scope === version.scope && known.sid === version.sid && known.n === version.n);
    if (seen !== undefined && Date.parse(confirm.at) < Date.parse(seen.at)) return deny("label-mismatch", "sealed-release-confirm-older");
    return confirm;
  }

  /**
   * The code a denial is journaled with: its own while the operation has fewer lines of that code in 24 hours than the
   * code's bound, then once the code's summary line, then nothing (null). A code outside the reserved class is journaled
   * so only while its pot holds fewer than `POT_LINES_PER_OP` lines; a full pot gives once its pot summary line.
   */
  private journalCode(task: ReleaseTask, denied: Denied): string | null {
    const journal = this.deps.state.journal();
    const since = new Date(this.deps.now().getTime() - DAY_MS);
    const count = (codes?: ReadonlySet<string>): number => journal.deniedCount({ op: task.op, since, ...(codes === undefined ? {} : { codes }) });
    const reserved = denied.alarm !== null || RESERVED_CODES.has(denied.code);
    if (!reserved) {
      const host = HOST_CAUSED.has(denied.code);
      const pot = host ? count(HOST_POT) : count() - count(HOST_POT) - count(RESERVED_CLASS) - count(POT_SUMMARIES);
      const potSummary = host ? HOST_POT_SUPPRESSED : HOLDER_POT_SUPPRESSED;
      if (pot >= POT_LINES_PER_OP) return count(new Set([potSummary])) === 0 ? potSummary : null;
    }
    const bound = reserved ? RESERVED_LINES_PER_OP : HOST_CAUSED.has(denied.code) ? DENIED_LINES_PER_OP : HOLDER_DENIED_LINES_PER_OP;
    if (count(new Set([denied.code])) < bound) return denied.code;
    const summary = suppressedCode(denied.code);
    return count(new Set([summary])) === 0 ? summary : null;
  }

  private unjournaled(task: ReleaseTask, denied: Denied): Denied {
    if (denied.reason !== "replay") this.denied.set(task.release_id, { ...denied, checked: { scope: task.scope, op: task.op, ref: task.ref } });
    return denied;
  }

  /**
   * The operation's signature by the pinned current strict epoch of the request's scope (the scope binding is
   * `verifyOperation`'s), and the request's `op` equal to the signed one. A verified operation is kept by its signed
   * bytes and the signers it was checked against, so the same operation again spawns no process.
   */
  private async verifiedOperation(task: ReleaseTask): Promise<Verified | Denied> {
    const strict = servedStrict(this.deps.state)(task.scope);
    if (strict === undefined) return deny("operation", "sealed-release-scope-unpinned");
    const key = createHash("sha256").update(JSON.stringify([task.scope, task.operation.statement, task.operation.signature, strict.signers])).digest("hex");
    let operation = this.operations.get(key);
    if (operation === undefined) {
      const ctx: SealedContext = { keygen: this.deps.keygen, instance: this.deps.instance, scope: task.scope };
      const signed: SignedBytes = { bytes: Buffer.from(task.operation.statement, "utf8"), signature: task.operation.signature };
      const result = await (this.deps.verifyOperation ?? verifyOperation)(ctx, strict, signed);
      if (!result.ok) return deny("operation", result.code);
      operation = result.statement;
      this.operations.set(key, operation);
    }
    if (operation.op !== task.op) return deny("operation", "sealed-release-op");
    return { verdict: "verified", operation, strict };
  }
}

/** Tier, replay, the request's lifetime and the held revocations (P14), none of which costs a process. */
function beforeOperation(deps: DecisionDeps, task: ReleaseTask): Denied | null {
  // `strict` blobs wait for the interactive holder (PR 6), as in `verifyTask`: refused before any check (a4).
  if (task.tier !== "standard") return deny("blob-mismatch", "sealed-release-tier");
  if (deps.state.journal().has(task.release_id)) return deny("replay", "sealed-release-replay");
  if (deps.now().getTime() > Date.parse(task.expires_at)) return deny("operation", "sealed-release-expired");
  return revocationDenial(deps.held.statementsOf(task.scope), task);
}

/** A `revoke-op` of the request's operation, or a locked or deleted sid (P14). */
function revocationDenial(revocations: readonly SealedStatementOf<typeof REVOKE_NAMESPACE>[], task: ReleaseTask): Denied | null {
  if (revocations.some((revocation) => revocation.action === "revoke-op" && revocation.target === task.op)) return deny("operation", "sealed-release-revoked");
  const state = revocationState(revocations, SealedScopeName.parse(task.scope), SealedSid.parse(sidOf(task)));
  return state === "open" ? null : deny("operation", `sealed-release-${state}`);
}

/** The sid of the request's versioned ref (`SealedVersionRef`, so it always parses); the host's word until the ref step. */
function sidOf(task: ReleaseTask): string {
  return SEALED_REF.exec(task.ref)?.[2] ?? "";
}

interface Pending {
  checked: Extract<Prechecked<typeof REVOKE_NAMESPACE>, { ok: true }>;
  signature: string;
}

/**
 * The revocations of the request this holder does not hold yet that pass the pre-checks of 4h, at no cost. More than
 * `REQUEST_VERIFY_LIMIT` of them deny before the operation's signature, so this denial never reaches the journal.
 */
function pendingRevocations(deps: DecisionDeps, task: ReleaseTask): Pending[] | Denied {
  const gate = { instance: deps.instance, now: deps.now, strictOf: servedStrict(deps.state) };
  const pending = task.revocations.flatMap((line) => {
    if (deps.held.has(signedSha256(line.statement))) return [];
    const checked = precheck(gate, REVOKE_NAMESPACE, { statement: line.statement, signature: line.signature });
    return checked.ok && checked.statement.scope === task.scope ? [{ checked, signature: line.signature }] : [];
  });
  return pending.length > REQUEST_VERIFY_LIMIT ? deny("operation", "sealed-release-revocations-bound") : pending;
}

/**
 * The pending revocations of the request, checked only once every check before them passed, so a host without a fitting
 * signed operation starts no process for them. Each is checked against the pinned strict epoch (S4): one refused is the
 * host's and left out (a forged `unlock` opens nothing); one without a verdict, by time or by a signal from elsewhere,
 * denies.
 */
async function requestRevocations(deps: DecisionDeps, task: ReleaseTask, pending: readonly Pending[]): Promise<Denied | Revocation[]> {
  const verified: Revocation[] = [];
  for (const { checked, signature } of pending) {
    const verdict = await deps.verifyRevocation({ keygen: deps.keygen, instance: deps.instance, scope: task.scope }, checked.strict, REVOKE_NAMESPACE, { bytes: checked.bytes, signature });
    if (verdict === "timeout") return deny("operation", "sealed-release-revocation-unverified");
    if (verdict === "ok") verified.push(checked.statement);
  }
  return revocationDenial([...deps.held.statementsOf(task.scope), ...verified], task) ?? verified;
}

interface Verified {
  verdict: "verified";
  operation: SealedOperation;
  strict: StrictRecipientSet;
}

/**
 * The signed ref entry the request's version falls under: a signed `@n` admits only that `n`; an unversioned signed ref
 * admits the version here, and 4i-3 binds it by the rollback rule (16.6) to the confirmation the holder checked itself.
 */
function refEntry(operation: SealedOperation, task: ReleaseTask): OperationRef | null {
  const asked = SEALED_REF.exec(task.ref);
  if (asked?.[1] !== task.scope || asked[3] !== String(task.n)) return null;
  const matches = operation.refs.filter((entry) => {
    const signed = SEALED_REF.exec(entry.ref);
    return signed?.[1] === task.scope && signed[2] === asked[2] && (signed[3] === undefined || signed[3] === String(task.n));
  });
  return matches.find((entry) => entry.ref.endsWith(`@${String(task.n)}`)) ?? matches[0] ?? null;
}

/** The checks of the operation that cost nothing: lifetime, expiry, its age against the state, ref, requester and sink. */
function operationDenial(deps: DecisionDeps, task: ReleaseTask, operation: SealedOperation, now: Date): Denied | OperationRef {
  if (!operationLifetime(operation, now).ok) return deny("operation", "sealed-operation-lifetime");
  if (now.getTime() > Date.parse(operation.not_after)) return deny("operation", "sealed-operation-expired");
  if (Date.parse(operation.created_at) < Date.parse(deps.state.current().created_at) + FUTURE_SKEW_MS) return deny("operation", "sealed-operation-before-state");
  const entry = refEntry(operation, task);
  if (entry === null) return deny("operation", "sealed-release-ref");
  if (!operation.requesters.includes(task.requester.grant)) return deny("operation", "sealed-release-requester");
  if (!operation.sinks.includes(task.sink)) return deny("operation", "sealed-release-sink");
  if (task.sink.startsWith("endpoint:") && !deps.endpoints.some((known) => `endpoint:${known.id}` === task.sink)) return deny("operation", "sealed-release-endpoint-unlisted");
  return entry;
}

/** Every step after the operation verified, in the order of 4i-2; a denial here is journaled (within the bound). */
async function afterOperation(deps: DecisionDeps, task: ReleaseTask, verified: Verified, pending: readonly Pending[]): Promise<Decision> {
  const { operation, strict } = verified;
  const now = deps.now();
  const entry = operationDenial(deps, task, operation, now);
  if ("verdict" in entry) return entry;
  const revocations = await requestRevocations(deps, task, pending);
  if (!Array.isArray(revocations)) return revocations;
  const counted = countedDenial(deps, task, operation, now);
  if (counted !== null) return counted;
  const stops = readStops(deps.state.dir);
  if (stops.unreadable || stops.stops.size > 0) return deny("stopped", "sealed-holder-stop");
  if (deps.state.current().fresh) return deny("stopped", "sealed-holder-fresh");
  if (!(await deps.listed(task.scope))) return deny("stopped", "sealed-holder-fresh-unlisted");
  const gate = await deps.gate();
  if (gate !== "ok") return deny("pre-check", gate === "off" ? "sealed-integrity-gate-off" : "sealed-integrity-gate");
  // The always-on holder shows nothing to a person and restores nothing: both sinks are refused here (S2 of the 4i-2 review).
  if (task.sink === "restore" || task.sink === "display") return deny("operation", `sealed-release-${task.sink}`);
  if (!blobTierAllowed(strict, entry.kind, "standard").ok) return deny("blob-mismatch", "sealed-blob-floor", "sealed-blob-floor");
  return { verdict: "pass", operation, entry, strict, revocations };
}

/** The fields every journal line of `task` names; the sid is that of `task.ref`, the one the cap per entry counts by. */
function lineOf(deps: DecisionDeps, task: ReleaseTask): Omit<Extract<ReleaseCommit["line"], { kind: "release" }>, "kind"> {
  return {
    release_id: task.release_id,
    op: task.op,
    scope: task.scope,
    sid: sidOf(task),
    n: task.n,
    sink: task.sink,
    requester: task.requester.grant,
    blob_sha256: task.blob_sha256,
    at: deps.now().toISOString(),
  };
}

/** The content checks passed: what the commit writes, the blob and the confirmation the envelope is compared with. */
interface Checked {
  commit: ReleaseCommit;
  blob: Buffer;
  confirm: Confirmation;
  /** The hash the version's `SealedDates` is compared with (`datedHash`), again in the line's turn. */
  dated: string;
}

/** The decryption and the envelope passed: the value and the signed entry's kind, for the sink after the turn of the queue. */
interface Opened {
  verdict: "opened";
  value: Buffer;
  kind: ReleasedKind;
}

/**
 * The confirmation's signature by the pinned current strict epoch: refused is `sealed-release-unconfirmed`; no verdict,
 * by time, a signal from elsewhere or an `ssh-keygen` that could not start, is `sealed-release-confirm-unverified`, a
 * denial as for a `SealedDates` (S3 of the 4i-3 security review), never an exception that ends the decision.
 */
async function confirmSignatureDenial(deps: DecisionDeps, task: ReleaseTask, passed: Passed, signed: SignedBytes): Promise<Denied | null> {
  const ctx: SealedContext = { keygen: deps.keygen, instance: deps.instance, scope: task.scope };
  try {
    const verified = await verifyScopeStatement(ctx, passed.strict, CONFIRM_NAMESPACE, signed);
    if (verified.ok) return null;
    return deny("unconfirmed", "timeout" in verified || "interrupted" in verified ? "sealed-release-confirm-unverified" : "sealed-release-unconfirmed");
  } catch (error) {
    if (passingSshFailure(error)) return deny("unconfirmed", "sealed-release-confirm-unverified");
    // A failure after `ssh-keygen` started is no proof of a passing state: refused, as `newDates` does (fail-closed).
    if (error instanceof Error && "code" in error) return deny("unconfirmed", "sealed-release-unconfirmed");
    throw error;
  }
}

/**
 * The blob's own hash against the request's (alarm), the hash pin of 16.6 and the rollback rule: a ref the operation
 * signed without `@n` admits no `n` below the highest the holder saw. A pin on the served chain (`hashes`, generation 1
 * first) follows to the served hash in the release's commit (`from`, 16.19 4j-2); a served hash before the pin on the
 * chain or off it is another hash for a pinned version (alarm).
 */
function hashDenial(deps: DecisionDeps, task: ReleaseTask, passed: Passed, blob: Buffer, hashes: readonly string[]): Denied | { from: string | null } {
  if (sha256Hex(blob) !== task.blob_sha256) return deny("blob-mismatch", "sealed-blob-mismatch", "sealed-blob-mismatch");
  const sid = sidOf(task);
  const pin = deps.state.hashPins().find((known) => known.scope === task.scope && known.sid === sid && known.n === task.n);
  if (pin !== undefined && !hashes.includes(pin.sha256)) return deny("blob-mismatch", "sealed-release-hash-pin", "sealed-release-hash-pin");
  const unversioned = SEALED_REF.exec(passed.entry.ref)?.[3] === undefined;
  const highest = deps.state.highestN().find((known) => known.scope === task.scope && known.sid === sid)?.n ?? 0;
  if (unversioned && task.n < highest) return deny("blob-mismatch", "sealed-release-rollback");
  return { from: pin === undefined || pin.sha256 === task.blob_sha256 ? null : pin.sha256 };
}

/**
 * The date pin in the order of S11, then the blob's standard set among the own pins: a pinned version needs exactly its
 * pinned statement and days; only then, for a version not pinned, a statement is checked as in 4e-1b and pinned with the
 * release's state changes, one naming a strict epoch above the own pin denied with its own alarm; a version without a
 * pin and without a statement passes unbound. Every date failure is reason `envelope-mismatch` (16.14 4i).
 */
async function datesAndSet(deps: DecisionDeps, task: ReleaseTask, dated: string): Promise<Denied | { set: RecipientSet; datePin: DatePin | null }> {
  const { version, pin } = datePinOf(deps, task, dated);
  const mismatch = datePinDenial(version, task, pin);
  if (mismatch !== null) return mismatch;
  const set = deps.state.pinStore(task.scope).history("standard").find((known) => known.set.epoch === task.epoch)?.set;
  if (set === undefined) return deny("blob-mismatch", "sealed-release-set-unpinned");
  if (pin !== undefined || task.dates === null) return { set, datePin: null };
  const checked = await newDates({ keygen: deps.keygen, instance: deps.instance, state: deps.state }, version, set, task.dates);
  if (checked.ok === "defer") return deny("envelope-mismatch", "sealed-dates-pin-behind", "sealed-dates-pin-behind");
  if (checked.ok === "retry") return deny("envelope-mismatch", "sealed-release-dates-unverified");
  if (!checked.ok) return deny("envelope-mismatch", "sealed-dates-mismatch", "sealed-dates-mismatch");
  return { set, datePin: { scope: version.scope, sid: version.sid, n: version.n, sha256: signedSha256(task.dates.statement) } };
}

/** The request's version as the date checks read it, with the hash of `datedHash`, and its date pin as the state holds it now. */
function datePinOf(deps: DecisionDeps, task: ReleaseTask, dated: string): { version: DatedVersion; pin: DatePin | undefined } {
  const version: DatedVersion = { instance: deps.instance, scope: task.scope, sid: sidOf(task), n: task.n, blobSha256: dated, validUntil: task.valid_until, documentDate: task.document_date };
  return { version, pin: deps.state.datePins().find((known) => known.scope === version.scope && known.sid === version.sid && known.n === version.n) };
}

/** A pinned version needs exactly its pinned statement and days (S11); otherwise the mismatch with its alarm. */
function datePinDenial(version: DatedVersion, task: ReleaseTask, pin: DatePin | undefined): Denied | null {
  return pin !== undefined && !pinnedDates(version, task.dates, pin) ? deny("envelope-mismatch", "sealed-dates-mismatch", "sealed-dates-mismatch") : null;
}

/**
 * T3, in the writer's turn of the journal line: a stop of `stop.d/`, read from disk, and the held revocations as the
 * writer last wrote them (only this process writes `revocations.jsonl`, under the lock), together with the request's
 * verified ones; so a stop or revocation that came while the release waited binds it. Then the date pin as the writer
 * holds it (16.18 4i-6a, w10): `verify` pins through the same writer outside the decisions' queue, so another statement
 * it pinned since the date step denies the release here, and the release never goes on with the statement it checked.
 * The operation's `not_after` and the request's `expires_at` are read again at the clock of this turn: the gate's request
 * may have waited for the holder's one place (S2 of the #422 review), and no release passes after either.
 */
function lateDenial(deps: DecisionDeps, task: ReleaseTask, passed: Passed, dated: string): Denied | null {
  const now = deps.now().getTime();
  if (now > Date.parse(passed.operation.not_after)) return deny("operation", "sealed-operation-expired");
  if (now > Date.parse(task.expires_at)) return deny("operation", "sealed-release-expired");
  const stops = readStops(deps.state.dir);
  if (stops.unreadable || stops.stops.size > 0) return deny("stopped", "sealed-holder-stop");
  const revoked = revocationDenial([...deps.held.statementsOf(task.scope), ...passed.revocations], task);
  if (revoked !== null) return revoked;
  const { version, pin } = datePinOf(deps, task, dated);
  return datePinDenial(version, task, pin);
}

/**
 * The envelope against the signed ref entry and `op.scope`, never the host's request (16.8): scope, sid, version, kind,
 * and the subject: the envelope's where it is not `unresolved`, otherwise the confirmation's, equal to the entry's; a
 * resolved envelope's equal to the confirmation's (R19).
 */
function envelopeBinds(envelope: SealedEnvelope, task: ReleaseTask, passed: Passed, confirm: Confirmation): boolean {
  const signed = SEALED_REF.exec(passed.entry.ref);
  const subject = envelope.subject.type === "unresolved" ? confirm.subject : envelope.subject;
  return (
    envelope.scope === passed.operation.scope &&
    envelope.scope === signed?.[1] &&
    envelope.sid === signed[2] &&
    envelope.version === task.n &&
    envelope.kind === passed.entry.kind &&
    canonicalJson(subject) === canonicalJson(passed.entry.subject) &&
    (envelope.subject.type === "unresolved" || canonicalJson(confirm.subject) === canonicalJson(envelope.subject))
  );
}

/**
 * The decryption after the synced line, at the bound of a value (a `standard` blob is always one, 16.18 item 5); the
 * padded plaintext is zeroed, the value leaves as a buffer of its own.
 */
async function opened(deps: DecisionDeps, task: ReleaseTask, passed: Passed, checked: Checked): Promise<Denied | Opened> {
  const result = await withPlaintext(deps.decrypt, checked.blob, VALUE_BUCKET, undefined, (plain) => {
    const envelope = envelopeOf(plain, VALUE_BUCKET);
    return envelope?.form === "value" && envelopeBinds(envelope, task, passed, checked.confirm) ? Buffer.from(envelope.value, "utf8") : null;
  });
  if (!result.ok) return afterLine("blob-mismatch", result.code, result.code === "sealed-blob-decrypt-transient" ? null : result.code);
  if (result.value === null) return afterLine("envelope-mismatch", "sealed-release-envelope", "envelope-mismatch");
  return { verdict: "opened", value: result.value, kind: passed.entry.kind };
}

/** The own count against `max_releases`, then the caps per entry and per scope in 24 hours, all from the journal. */
function countedDenial(deps: DecisionDeps, task: ReleaseTask, operation: SealedOperation, now: Date): Denied | null {
  const journal = deps.state.journal();
  if (journal.releaseCount({ op: operation.op }) >= operation.max_releases) return deny("cap", "sealed-release-max");
  const since = new Date(now.getTime() - DAY_MS);
  if (journal.releaseCount({ scope: task.scope, sid: sidOf(task), since }) >= deps.caps.entry) return deny("cap", "sealed-release-cap-entry");
  if (journal.releaseCount({ scope: task.scope, since }) >= deps.caps.scope) return deny("cap", "sealed-release-cap-scope");
  return null;
}
