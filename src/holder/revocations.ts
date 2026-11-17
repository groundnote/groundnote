import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "../log.js";
import { appendSynced, writeAtomically } from "../sealed/atomic-file.js";
import { parseSignedStatement, verifyScopeStatement, type SealedContext, type SignedBytes } from "../sealed/chain.js";
import { RELAY_PATH, RelayAnswer } from "../sealed/direct.js";
import { notInFuture } from "../sealed/operation.js";
import type { SealedStatementOf, StrictRecipientSet } from "../sealed/statements.js";
import type { ChannelAnswer } from "./client.js";
import { HolderError } from "./config.js";
import { SignedLine, type OpenedState } from "./state.js";

/**
 * The revocations and lists the always-on holder holds (docs/architecture.md §16.8, §16.14 4h, B2, U1, R14): every
 * `SealedRevoke` as signed in `revocations.jsonl`, kept forever, and per scope the `SealedRevocationList` of the current
 * `state_id` in `lists/<state_id>.<scope>.json`. Both reach the holder over the direct path (`direct.ts`), revocations
 * also over the host's relay (`relayRound`); whichever way, the same pre-checks run before an `ssh-keygen` is spawned.
 */

export const REVOKE_NAMESPACE = "groundnote-sealed-revoke";
export const LIST_NAMESPACE = "groundnote-sealed-revocation-list";
export type DirectNamespace = typeof REVOKE_NAMESPACE | typeof LIST_NAMESPACE;
const REVOCATIONS_FILE = "revocations.jsonl";
const LISTS_DIR = "lists";
/** New verifications of relayed revocations per poll round (R14): a host cannot turn invented ones into a spawn flood. */
export const RELAY_VERIFY_PER_ROUND = 64;

/** `revoke_sha256`: the SHA-256 of a statement's signed bytes, its UTF-8 text. */
export function signedSha256(statement: string): string {
  return createHash("sha256").update(statement, "utf8").digest("hex");
}

/**
 * The verdict of one `ssh-keygen -Y verify` of a signer's statement against the pinned strict chain. `timeout`: killed
 * without a verdict, a transport error, never a refusal (as the integrity check, 16.16 4f-1e-2b-1 point 8): the relay
 * stops its round before it and the listener answers `sealed-direct-busy`, so the statement is checked again.
 */
/** `timeout`: no verdict, whether `ssh-keygen` ran out of time or ended by a signal from elsewhere (S4 of the 4i-2 review). */
export type VerifyVerdict = "ok" | "refused" | "timeout";
export type VerifyPort = (ctx: SealedContext, strict: StrictRecipientSet, namespace: DirectNamespace, signed: SignedBytes) => Promise<VerifyVerdict>;
export const verifyBySshKeygen: VerifyPort = async (ctx, strict, namespace, signed) => {
  const result = await verifyScopeStatement(ctx, strict, namespace, signed);
  if (result.ok) return "ok";
  return "timeout" in result || "interrupted" in result ? "timeout" : "refused";
};

/** The scope a held revocation names; one that does not parse makes `revocations.jsonl` corrupt, never a skipped line. */
function scopeOf(statement: string): string {
  const parsed = parseSignedStatement(REVOKE_NAMESPACE, Buffer.from(statement, "utf8"));
  if (!parsed.ok) throw new HolderError("sealed-holder-state-corrupt", `${REVOCATIONS_FILE} holds a line that is no SealedRevoke; the holder does not start over it`);
  return parsed.statement.scope;
}

/**
 * The revocations this holder holds, by the SHA-256 of their signed bytes: read from `revocations.jsonl` at the start
 * (which `openState` checked line by line), so a revocation once held binds after a restart whatever the host serves.
 */
export class HeldRevocations {
  private readonly held = new Map<string, { line: SignedLine; scope: string }>();

  constructor(private readonly state: Pick<OpenedState, "dir" | "writer">) {
    const text = readFileSync(join(state.dir, REVOCATIONS_FILE), "utf8");
    for (const line of text.split("\n")) {
      if (line === "") continue;
      const signed = SignedLine.parse(JSON.parse(line));
      this.held.set(signedSha256(signed.statement), { line: signed, scope: scopeOf(signed.statement) });
    }
  }

  has(sha256: string): boolean {
    return this.held.has(sha256);
  }

  /** Held as a revocation of `scope`: a list of one scope is complete only with revocations of that scope. */
  holds(sha256: string, scope: string): boolean {
    return this.held.get(sha256)?.scope === scope;
  }

  get(sha256: string): SignedLine | undefined {
    return this.held.get(sha256)?.line;
  }

  /** Every held revocation of `scope`, parsed; each was verified before it was held (4h), so a release binds to it (P14). */
  statementsOf(scope: string): SealedStatementOf<typeof REVOKE_NAMESPACE>[] {
    const out: SealedStatementOf<typeof REVOKE_NAMESPACE>[] = [];
    for (const { line, scope: held } of this.held.values()) {
      if (held !== scope) continue;
      const parsed = parseSignedStatement(REVOKE_NAMESPACE, Buffer.from(line.statement, "utf8"));
      if (!parsed.ok) throw new HolderError("sealed-holder-state-corrupt", `${REVOCATIONS_FILE} holds a line that is no SealedRevoke`);
      out.push(parsed.statement);
    }
    return out;
  }

  /**
   * Appends a verified revocation through the serial writer, synced (B2): the promise resolves only once it is durable,
   * so a receipt is signed after it and never for a revocation a crash could lose. One held already is not written twice.
   */
  hold(line: SignedLine): Promise<string> {
    const sha256 = signedSha256(line.statement);
    return this.state.writer.run(() => {
      if (this.held.has(sha256)) return sha256;
      const signed = SignedLine.parse({ statement: line.statement, signature: line.signature });
      const scope = scopeOf(signed.statement);
      appendSynced(this.state.dir, REVOCATIONS_FILE, JSON.stringify(signed));
      this.held.set(sha256, { line: signed, scope });
      return sha256;
    });
  }
}

/** Stores a verified list through the serial writer as `lists/<state_id>.<scope>.json`, replacing one of the same state and scope. */
export function storeList(state: Pick<OpenedState, "dir" | "writer">, stateId: string, scope: string, line: SignedLine): Promise<void> {
  return state.writer.run(() => {
    writeAtomically(join(state.dir, LISTS_DIR), `${stateId}.${scope}.json`, `${JSON.stringify(SignedLine.parse({ statement: line.statement, signature: line.signature }))}\n`);
  });
}

/** The pinned strict epoch of a served scope: the only chain a revocation or list is checked against (S4). */
export function servedStrict(state: Pick<OpenedState, "servedScopes" | "pinStore">): (scope: string) => StrictRecipientSet | undefined {
  return (scope) => (state.servedScopes().includes(scope) ? state.pinStore(scope).pinned().strict?.set : undefined);
}

export interface StatementGate {
  instance: string;
  now: () => Date;
  strictOf: (scope: string) => StrictRecipientSet | undefined;
}

/** Why a statement was refused before any spawn: the name of the check, never a value. */
export type PrecheckReason = "canonical" | "statement" | "instance" | "scope" | "future";
export type Prechecked<N extends DirectNamespace> =
  | { ok: true; statement: SealedStatementOf<N>; strict: StrictRecipientSet; bytes: Buffer; sha256: string }
  | { ok: false; reason: PrecheckReason };

/**
 * The pre-checks of 4d-1 that cost no process: the canonical form of the statement of `namespace`, `instance`, a scope
 * with a pinned strict epoch and `at` not beyond the clock plus 5 minutes.
 */
export function precheck<N extends DirectNamespace>(gate: StatementGate, namespace: N, line: SignedLine): Prechecked<N> {
  const bytes = Buffer.from(line.statement, "utf8");
  const parsed = parseSignedStatement(namespace, bytes);
  if (!parsed.ok) return { ok: false, reason: parsed.code === "sealed-statement-not-canonical" ? "canonical" : "statement" };
  const head: { instance: string; scope: string; at: string } = parsed.statement;
  if (head.instance !== gate.instance) return { ok: false, reason: "instance" };
  const strict = gate.strictOf(head.scope);
  if (strict === undefined) return { ok: false, reason: "scope" };
  if (!notInFuture(head.at, gate.now()).ok) return { ok: false, reason: "future" };
  return { ok: true, statement: parsed.statement, strict, bytes, sha256: signedSha256(line.statement) };
}

export interface ListCheck {
  state: Pick<OpenedState, "dir" | "current" | "servedScopes" | "pinStore">;
  held: Pick<HeldRevocations, "holds">;
  keygen: string;
  instance: string;
  holder: string;
  verify?: VerifyPort;
}

function readList(path: string): SignedLine | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  return SignedLine.parse(JSON.parse(text));
}

/**
 * Whether `scope` has its list for the current `state_id` (U1): stored, naming this instance, scope, holder and
 * `state_id`, every hash it names held, and signed by a signer of the pinned strict chain, checked again here rather
 * than trusted from the time it was stored, since the file lies in `state_dir` and the chain may have moved on.
 */
async function listed(input: ListCheck, scope: string): Promise<boolean> {
  const stateId = input.state.current().state_id;
  const line = readList(join(input.state.dir, LISTS_DIR, `${stateId}.${scope}.json`));
  const strict = servedStrict(input.state)(scope);
  if (line === null || strict === undefined) return false;
  const bytes = Buffer.from(line.statement, "utf8");
  const parsed = parseSignedStatement(LIST_NAMESPACE, bytes);
  if (!parsed.ok) return false;
  const list = parsed.statement;
  if (list.instance !== input.instance || list.scope !== scope || list.holder !== input.holder || list.state_id !== stateId) return false;
  if (!list.revoke_sha256.every((hash) => input.held.holds(hash, scope))) return false;
  // A timeout counts as unlisted here: `resume` refuses and is run again, nothing moves on past it.
  return (await (input.verify ?? verifyBySshKeygen)({ keygen: input.keygen, instance: input.instance, scope }, strict, LIST_NAMESPACE, { bytes, signature: line.signature })) === "ok";
}

/** The scopes of `scopes` without their list for the current `state_id`: `resume` out of fresh, and the release gate of 4i. */
export async function unlistedScopes(input: ListCheck, scopes: readonly string[]): Promise<string[]> {
  const unlisted: string[] = [];
  for (const scope of scopes) if (!(await listed(input, scope))) unlisted.push(scope);
  return unlisted;
}

export interface RelayDeps {
  gate: StatementGate;
  keygen: string;
  held: HeldRevocations;
  verify: VerifyPort;
  /** `GET <path>` over the key-holder channel; the run's signal cuts it. */
  request: (path: string, signal: AbortSignal) => Promise<ChannelAnswer>;
  /** The newest `received_at` taken, in memory only: a start reads everything once (R14). */
  cursor: { since: string | null };
  log: Pick<Logger, "info" | "warn">;
  signal: AbortSignal;
}

async function fetchRelay(deps: RelayDeps): Promise<RelayAnswer | null> {
  const path = deps.cursor.since === null ? RELAY_PATH : `${RELAY_PATH}?since=${encodeURIComponent(deps.cursor.since)}`;
  let answer: ChannelAnswer;
  try {
    answer = await deps.request(path, deps.signal);
  } catch (error) {
    if (!(error instanceof HolderError)) throw error;
    deps.log.warn("holder-relay", { code: error.code });
    return null;
  }
  // A host before 4h has no relay: the direct path still delivers, so the round goes on (R14).
  if (answer.status === 404) {
    deps.log.info("holder-relay-absent", {});
    return null;
  }
  const parsed = answer.status === 200 ? RelayAnswer.safeParse(answer.body) : null;
  if (parsed?.success !== true) {
    deps.log.warn("holder-relay", { code: "sealed-holder-channel-failed", status: answer.status });
    return null;
  }
  return parsed.data;
}

/**
 * After a round that pinned an epoch the relay reads everything again: a revocation refused before, because its signer
 * or its scope came only with that epoch, is then verified (held ones cost no spawn, at most
 * `RELAY_VERIFY_PER_ROUND` new ones a round). A revocation refused for an `at` beyond the clock plus 5 minutes is not
 * read again until a restart: only a clock error refuses it, and the direct path still delivers it.
 */
export function rewindAfterPins(cursor: RelayDeps["cursor"], pinned: readonly unknown[]): void {
  if (pinned.length > 0) cursor.since = null;
}

/**
 * One relay round (R14): the host's revocations of the served scopes; one held already or failing a pre-check costs no
 * spawn, at most `RELAY_VERIFY_PER_ROUND` new ones are verified, and the cursor stops before the first left over or
 * the first whose verification timed out, so the next round (`since` inclusive) serves it again; one refused moves the
 * cursor on until `rewindAfterPins`. A relay failure is logged and never ends the poll.
 */
export async function relayRound(deps: RelayDeps): Promise<void> {
  const answer = await fetchRelay(deps);
  if (answer === null) return;
  let verified = 0;
  let refused = 0;
  for (const entry of answer.revocations) {
    if (deps.signal.aborted) return;
    const line = { statement: entry.statement, signature: entry.signature };
    const checked = precheck(deps.gate, REVOKE_NAMESPACE, line);
    if (checked.ok && checked.statement.scope === entry.scope && !deps.held.has(checked.sha256)) {
      if (verified >= RELAY_VERIFY_PER_ROUND) break;
      verified += 1;
      const verdict = await deps.verify({ keygen: deps.keygen, instance: deps.gate.instance, scope: entry.scope }, checked.strict, REVOKE_NAMESPACE, { bytes: checked.bytes, signature: entry.signature });
      // No verdict: the cursor stays before this entry, so the next round asks it again (as at the budget).
      if (verdict === "timeout") {
        deps.log.warn("holder-relay-timeout", { verified, refused });
        return;
      }
      if (verdict === "ok") await deps.held.hold(line);
      else refused += 1;
    }
    deps.cursor.since = entry.received_at;
  }
  if (verified > 0) deps.log.info("holder-relay", { verified, refused });
}
