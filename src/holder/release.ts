import type { z } from "zod";
import { blobTierAllowed, FUTURE_SKEW_MS, type SealedContext, type SignedBytes } from "../sealed/chain.js";
import type { ReleaseTask } from "../sealed/channel.js";
import { operationLifetime, revocationState, verifyOperation } from "../sealed/operation.js";
import { SEALED_REF } from "../sealed/ref.js";
import { SealedScopeName, SealedSid, type ReleaseReason, type SealedOperation, type SealedStatementOf, type StrictRecipientSet } from "../sealed/statements.js";
import type { ReleaseBlock } from "./config.js";
import { precheck, REVOKE_NAMESPACE, servedStrict, signedSha256, type HeldRevocations, type VerifyPort } from "./revocations.js";
import type { OpenedState, SerialWriter } from "./state.js";
import { readStops } from "./stop.js";

/**
 * The release decision of the always-on holder up to the kind floor (docs/architecture.md §16.14 4i, §16.18 4i-2): one
 * decision at a time per process (B1), every step on the holder's own durable state, the first failure answers. The
 * host's request is its word only: `op`, `ref`, `n`, requester and sink are checked against the signed operation the
 * request carries verbatim. A denial from the step after the operation verified on is journaled (a1 of 16.18), so one
 * release id is never decided twice; an earlier one is not, so a host cannot fill the journal with invented ids.
 */

const DAY_MS = 24 * 60 * 60_000;

/**
 * The most revocations of one request checked by `ssh-keygen` in one decision. A request carries the revocations of
 * its own operation only (a8 of 16.17; from PR 8 also those of its sid), which are a few; 16 is a quarter of
 * `RELAY_VERIFY_PER_ROUND`, so a decision spawns at most what a quarter of a relay round does, and more denies.
 */
export const REQUEST_VERIFY_LIMIT = 16;

export type Reason = z.infer<typeof ReleaseReason>;

export interface DecisionDeps {
  instance: string;
  keygen: string;
  state: Pick<OpenedState, "dir" | "current" | "pinStore" | "servedScopes" | "journal" | "appendJournal">;
  held: Pick<HeldRevocations, "has" | "statementsOf">;
  caps: ReleaseBlock["caps"];
  /** The one queue of decisions; the re-seal of 4j runs its blobs in the same one (R13). */
  queue: SerialWriter;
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
export type Decision = Denied | Passed;

const deny = (reason: Reason, code: string, alarm: string | null = null): Denied => ({ verdict: "denied", reason, code, alarm });

/**
 * Decides `task` in the queue: the steps of 4i-2, then `after` with the passed decision in the same turn of the queue, so
 * the steps of 4i-3 and the journal line come before the next decision starts (B1).
 */
export function decideRelease<T>(deps: DecisionDeps, task: ReleaseTask, after: (passed: Passed) => Promise<T>): Promise<Denied | T> {
  return deps.queue.run(async () => {
    const decision = await decideUpToFloor(deps, task);
    return decision.verdict === "pass" ? after(decision) : decision;
  });
}

/** The steps of 4i-2 in their order; call it only inside the queue (`decideRelease`). */
export async function decideUpToFloor(deps: DecisionDeps, task: ReleaseTask): Promise<Decision> {
  const early = beforeOperation(deps, task);
  if (early !== null) return early;
  const verified = await verifiedOperation(deps, task);
  if (verified.verdict === "denied") return verified;
  const later = await afterOperation(deps, task, verified);
  if (later.verdict === "pass") return later;
  const journaled = await deps.state.appendJournal({
    kind: "denied",
    release_id: task.release_id,
    op: task.op,
    scope: task.scope,
    sid: sidOf(task),
    n: task.n,
    sink: task.sink,
    requester: task.requester.grant,
    blob_sha256: task.blob_sha256,
    at: deps.now().toISOString(),
    reason: later.reason,
    code: later.code,
  });
  return journaled ? later : deny("replay", "sealed-release-replay");
}

/** Tier, replay, the request's lifetime and the held revocations (P14), none of which costs a process: nothing here is journaled. */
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

/** The sid of the request's versioned ref (`SealedVersionRef`, so it always parses); the host's word until 4i-2's ref step. */
function sidOf(task: ReleaseTask): string {
  return SEALED_REF.exec(task.ref)?.[2] ?? "";
}

/**
 * The revocations of the request this holder does not hold yet, run only after the operation verified, so a host
 * without a signed operation starts no process. Every one passes the pre-checks of 4h first, at no cost; more than
 * `REQUEST_VERIFY_LIMIT` left to check denies before any `ssh-keygen`. Each is checked against the pinned strict epoch
 * (S4): one refused is the host's and left out (a forged `unlock` opens nothing), one whose check ran out of time denies.
 */
async function requestRevocationDenial(deps: DecisionDeps, task: ReleaseTask): Promise<Denied | null> {
  const gate = { instance: deps.instance, now: deps.now, strictOf: servedStrict(deps.state) };
  const pending = task.revocations.flatMap((line) => {
    if (deps.held.has(signedSha256(line.statement))) return [];
    const checked = precheck(gate, REVOKE_NAMESPACE, { statement: line.statement, signature: line.signature });
    return checked.ok && checked.statement.scope === task.scope ? [{ checked, signature: line.signature }] : [];
  });
  if (pending.length > REQUEST_VERIFY_LIMIT) return deny("operation", "sealed-release-revocations-bound");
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
 * The operation's signature by the pinned current strict epoch of the request's scope (the scope binding is
 * `verifyOperation`'s), and the request's `op` equal to the signed one.
 */
async function verifiedOperation(deps: DecisionDeps, task: ReleaseTask): Promise<Verified | Denied> {
  const strict = deps.state.servedScopes().includes(task.scope) ? deps.state.pinStore(task.scope).pinned().strict?.set : undefined;
  if (strict === undefined) return deny("operation", "sealed-release-scope-unpinned");
  const ctx: SealedContext = { keygen: deps.keygen, instance: deps.instance, scope: task.scope };
  const signed: SignedBytes = { bytes: Buffer.from(task.operation.statement, "utf8"), signature: task.operation.signature };
  const result = await (deps.verifyOperation ?? verifyOperation)(ctx, strict, signed);
  if (!result.ok) return deny("operation", result.code);
  if (result.statement.op !== task.op) return deny("operation", "sealed-release-op");
  return { verdict: "verified", operation: result.statement, strict };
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

/** Every step after the operation verified, in the order of 4i-2; a denial here is journaled. */
async function afterOperation(deps: DecisionDeps, task: ReleaseTask, verified: Verified): Promise<Decision> {
  const { operation, strict } = verified;
  const revoked = await requestRevocationDenial(deps, task);
  if (revoked !== null) return revoked;
  const now = deps.now();
  if (!operationLifetime(operation, now).ok) return deny("operation", "sealed-operation-lifetime");
  if (now.getTime() > Date.parse(operation.not_after)) return deny("operation", "sealed-operation-expired");
  if (Date.parse(operation.created_at) < Date.parse(deps.state.current().created_at) + FUTURE_SKEW_MS) return deny("operation", "sealed-operation-before-state");
  const entry = refEntry(operation, task);
  if (entry === null) return deny("operation", "sealed-release-ref");
  if (!operation.requesters.includes(task.requester.grant)) return deny("operation", "sealed-release-requester");
  if (!operation.sinks.includes(task.sink)) return deny("operation", "sealed-release-sink");
  const counted = countedDenial(deps, task, operation, now);
  if (counted !== null) return counted;
  const stops = readStops(deps.state.dir);
  if (stops.unreadable || stops.stops.size > 0) return deny("stopped", "sealed-holder-stop");
  if (deps.state.current().fresh) return deny("stopped", "sealed-holder-fresh");
  if (!(await deps.listed(task.scope))) return deny("stopped", "sealed-holder-fresh-unlisted");
  const gate = await deps.gate();
  if (gate !== "ok") return deny("pre-check", gate === "off" ? "sealed-integrity-gate-off" : "sealed-integrity-gate");
  if (task.sink === "restore") return deny("operation", "sealed-release-restore");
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
