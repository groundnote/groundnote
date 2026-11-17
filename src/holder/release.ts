import { createHash } from "node:crypto";
import type { z } from "zod";
import { blobTierAllowed, FUTURE_SKEW_MS, type SealedContext, type SignedBytes } from "../sealed/chain.js";
import type { ReleaseTask } from "../sealed/channel.js";
import { operationLifetime, revocationState, verifyOperation } from "../sealed/operation.js";
import { SEALED_REF } from "../sealed/ref.js";
import { SealedScopeName, SealedSid, type ReleaseReason, type SealedOperation, type SealedStatementOf, type StrictRecipientSet } from "../sealed/statements.js";
import type { ReleaseBlock } from "./config.js";
import { precheck, REVOKE_NAMESPACE, servedStrict, signedSha256, type HeldRevocations, type Prechecked, type VerifyPort } from "./revocations.js";
import { SerialWriter, type OpenedState } from "./state.js";
import { readStops } from "./stop.js";

/**
 * The release decision of the always-on holder up to the kind floor (docs/architecture.md §16.14 4i, §16.18 4i-2): one
 * decision at a time per process (B1), every step on the holder's own durable state, the first failure answers. The
 * host's request is its word only: `op`, `ref`, `n`, requester and sink are checked against the signed operation the
 * request carries verbatim. A denial from the step after the operation verified on is journaled (a1 of 16.18), at most
 * `DENIED_LINES_PER_OP` host-caused and `HOLDER_DENIED_LINES_PER_OP` other ones per operation in 24 hours, each class
 * with one summary line beyond; any other is kept in a bounded memory of the process, so the same release id gets the
 * same answer without a new check.
 */

const DAY_MS = 24 * 60 * 60_000;

/**
 * The most revocations of one request checked by `ssh-keygen` in one decision. A request carries the revocations of
 * its own operation only (a8 of 16.17; from PR 8 also those of its sid), which are a few; 16 is a quarter of
 * `RELAY_VERIFY_PER_ROUND`, so a decision spawns at most what a quarter of a relay round does, and more denies.
 */
export const REQUEST_VERIFY_LIMIT = 16;

/**
 * Journaled denials per operation in 24 hours that the host alone causes (S1 of the 4i-2 review): `HOST_CAUSED`. An
 * honest operation meets such a denial only now and then, so 8 show the operator every such pattern in the journal,
 * while a host that sends one signed operation again and again under new release ids adds at most 8 lines a day for it
 * and one line `sealed-release-denials-suppressed`, at most 63 within the bound of 7 days of an operation. Beyond them a
 * denial of `HOST_CAUSED` goes to the memory only.
 */
export const DENIED_LINES_PER_OP = 8;

/**
 * The denials a host can cause with a fitting signed operation and that show no state of the holder: a wrong ref,
 * requester or sink, an operation out of its time or older than the state, another `op`, and a revocation of the
 * request its check gave no verdict for (the request's revocations are the host's unsigned word). Every other denial
 * (a held revocation, a cap, a stop, the list, the gate, the floor) has the larger bound `HOLDER_DENIED_LINES_PER_OP`
 * of its own, so a flood of cheap ones cannot hide it (decided by the orchestrator, 2026-11-18).
 */
const HOST_CAUSED: ReadonlySet<string> = new Set(["sealed-release-ref", "sealed-release-requester", "sealed-release-sink", "sealed-operation-lifetime", "sealed-operation-expired", "sealed-operation-before-state", "sealed-release-op", "sealed-release-revocation-unverified"]);

/**
 * Journaled denials per operation in 24 hours that show the holder's state or carry an alarm. Such a denial repeats for
 * every request while the state stands (a stop, a spent cap), so 32 show it with room to spare; a host flooding one
 * operation into it adds at most 33 lines a day, at most 231 within the bound of 7 days. Beyond them the memory only.
 */
export const HOLDER_DENIED_LINES_PER_OP = 32;

/** The code of the one line per operation and window that says further denials of `HOST_CAUSED` went unjournaled. */
export const DENIALS_SUPPRESSED = "sealed-release-denials-suppressed";
/** The same for the other denials, beyond `HOLDER_DENIED_LINES_PER_OP`. */
export const HOLDER_DENIALS_SUPPRESSED = "sealed-release-holder-denials-suppressed";
const SUPPRESSED: ReadonlySet<string> = new Set([DENIALS_SUPPRESSED, HOLDER_DENIALS_SUPPRESSED]);

/** Release ids whose denial the memory keeps (the bound of `MAX_ALARM_KEYS`); the oldest goes first. */
export const DENIAL_MEMORY = 1024;

/** Verified operations kept per process, so a flood of one operation spawns its `ssh-keygen` once. */
const VERIFIED_OPERATIONS = 64;

export type Reason = z.infer<typeof ReleaseReason>;

export interface DecisionDeps {
  instance: string;
  keygen: string;
  state: Pick<OpenedState, "dir" | "current" | "pinStore" | "servedScopes" | "journal" | "appendJournal">;
  held: Pick<HeldRevocations, "has" | "statementsOf">;
  caps: ReleaseBlock["caps"];
  /** Checks a revocation the request carries and this holder does not hold yet. */
  verifyRevocation: VerifyPort;
  /** Whether `scope` has its stored list for the current `state_id` (V1, `unlistedScopes`). */
  listed: (scope: string) => Promise<boolean>;
  /** `integrityGate()` of 16.16: a check anew before each release. */
  gate: () => Promise<"ok" | "off" | "refused">;
  now: () => Date;
  /** `verifyOperation` of `src/sealed/operation.ts`; a test counts its calls. */
  verifyOperation?: typeof verifyOperation;
}

type OperationRef = SealedOperation["refs"][number];

export interface Denied {
  verdict: "denied";
  reason: Reason;
  code: string;
  alarm: string | null;
}
/** Every step up to the kind floor passed: the operation, its ref entry and the strict epoch it was checked against. */
export interface Passed {
  verdict: "pass";
  operation: SealedOperation;
  entry: OperationRef;
  strict: StrictRecipientSet;
}
type Decision = Denied | Passed;

const deny = (reason: Reason, code: string, alarm: string | null = null): Denied => ({ verdict: "denied", reason, code, alarm });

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

/**
 * The decisions of one holder process. Its queue is its own `SerialWriter`, never the state's writer (S3 of the 4i-2
 * review): a decision waits for state writes through `state.writer`, so sharing one queue would stall it on itself.
 * 4j's re-seal runs its blobs through `decide` of the same instance (R13).
 */
export class ReleaseDecisions {
  private readonly queue = new SerialWriter();
  private readonly denied = new Recent<Denied>(DENIAL_MEMORY);
  private readonly operations = new Recent<SealedOperation>(VERIFIED_OPERATIONS);

  constructor(private readonly deps: DecisionDeps) {}

  /**
   * Decides `task` in the queue: the steps of 4i-2, then `after` with the passed decision in the same turn of the queue,
   * so the steps of 4i-3 and the journal line come before the next decision starts (B1).
   */
  decide<T>(task: ReleaseTask, after: (passed: Passed) => Promise<T>): Promise<Denied | T> {
    return this.queue.run(async () => {
      const remembered = this.denied.get(task.release_id);
      if (remembered !== undefined) return remembered;
      const decision = await this.upToFloor(task);
      return decision.verdict === "pass" ? after(decision) : decision;
    });
  }

  private async upToFloor(task: ReleaseTask): Promise<Decision> {
    const before = beforeOperation(this.deps, task);
    if (before !== null) return this.unjournaled(task, before);
    const pending = pendingRevocations(this.deps, task);
    if (!Array.isArray(pending)) return this.unjournaled(task, pending);
    const verified = await this.verifiedOperation(task);
    if (verified.verdict === "denied") return this.unjournaled(task, verified);
    const later = await afterOperation(this.deps, task, verified, pending);
    if (later.verdict === "pass") return later;
    const code = this.journalCode(task, later);
    if (code === null) return this.unjournaled(task, later);
    const journaled = await this.deps.state.appendJournal({
      kind: "denied",
      release_id: task.release_id,
      op: task.op,
      scope: task.scope,
      sid: sidOf(task),
      n: task.n,
      sink: task.sink,
      requester: task.requester.grant,
      blob_sha256: task.blob_sha256,
      at: this.deps.now().toISOString(),
      reason: later.reason,
      code,
    });
    return journaled ? later : deny("replay", "sealed-release-replay");
  }

  /**
   * The code a denial is journaled with: its own while its class (`HOST_CAUSED` or the rest) has fewer lines for the
   * operation in 24 hours than its bound; then the first further one is journaled as the class's summary code and the
   * rest not at all (null).
   */
  private journalCode(task: ReleaseTask, denied: Denied): string | null {
    const journal = this.deps.state.journal();
    const since = new Date(this.deps.now().getTime() - DAY_MS);
    const hostLines = journal.deniedCount({ op: task.op, since, codes: HOST_CAUSED });
    const host = HOST_CAUSED.has(denied.code);
    const lines = host ? hostLines : journal.deniedCount({ op: task.op, since }) - hostLines - journal.deniedCount({ op: task.op, since, codes: SUPPRESSED });
    if (lines < (host ? DENIED_LINES_PER_OP : HOLDER_DENIED_LINES_PER_OP)) return denied.code;
    const summary = host ? DENIALS_SUPPRESSED : HOLDER_DENIALS_SUPPRESSED;
    return journal.deniedCount({ op: task.op, since, codes: new Set([summary]) }) === 0 ? summary : null;
  }

  private unjournaled(task: ReleaseTask, denied: Denied): Denied {
    if (denied.reason !== "replay") this.denied.set(task.release_id, denied);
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
async function requestRevocationDenial(deps: DecisionDeps, task: ReleaseTask, pending: readonly Pending[]): Promise<Denied | null> {
  const verified: SealedStatementOf<typeof REVOKE_NAMESPACE>[] = [];
  for (const { checked, signature } of pending) {
    const verdict = await deps.verifyRevocation({ keygen: deps.keygen, instance: deps.instance, scope: task.scope }, checked.strict, REVOKE_NAMESPACE, { bytes: checked.bytes, signature });
    if (verdict === "timeout") return deny("operation", "sealed-release-revocation-unverified");
    if (verdict === "ok") verified.push(checked.statement);
  }
  return revocationDenial([...deps.held.statementsOf(task.scope), ...verified], task);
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
  return entry;
}

/** Every step after the operation verified, in the order of 4i-2; a denial here is journaled (within the bound). */
async function afterOperation(deps: DecisionDeps, task: ReleaseTask, verified: Verified, pending: readonly Pending[]): Promise<Decision> {
  const { operation, strict } = verified;
  const now = deps.now();
  const entry = operationDenial(deps, task, operation, now);
  if ("verdict" in entry) return entry;
  const revoked = await requestRevocationDenial(deps, task, pending);
  if (revoked !== null) return revoked;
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
  return { verdict: "pass", operation, entry, strict };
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
