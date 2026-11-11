import type { Failure, SealedContext, SignedBytes, StatementCode } from "./chain.js";
import { FUTURE_SKEW_MS, verifyScopeStatement } from "./chain.js";
import { SEALED_REF } from "./ref.js";
import type { SshSignatureCode } from "./ssh-signature.js";
import type { SealedOperation, SealedScopeName, SealedSid, SealedStatementOf, SignerRole, SshFingerprint, StrictRecipientSet } from "./statements.js";

/**
 * The pure checks of a signed operation and of revocations (docs/architecture.md §16.8, §16.14 4a, D427). Signer tool,
 * host and holder call the same functions, so the bound they hold is one bound. No key: the import closure stays outside
 * `src/keys/**` (D422).
 */

/** The bound signer tool and holder hold themselves; `release.operation_max_days` may only lower it, never raise it. */
export const OPERATION_MAX_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export type OperationCode = StatementCode | Exclude<SshSignatureCode, "sealed-not-a-signer"> | "sealed-operation-ref-scope" | "sealed-operation-signer";

/**
 * A signed operation (namespace `groundnote-sealed-op`) for `ctx` through `verifyScopeStatement`: canonical bytes,
 * `instance` and `scope`, every ref in `op.scope` before `ssh-keygen` is spawned, and a signature by a signer of `strict`,
 * the pinned strict chain of `op.scope` (never a standard one, S4); a key outside it is `sealed-operation-signer`.
 */
export async function verifyOperation(
  ctx: SealedContext,
  strict: StrictRecipientSet,
  signed: SignedBytes,
): Promise<{ ok: true; statement: SealedOperation; signer: { fingerprint: SshFingerprint; role: SignerRole } } | Failure<OperationCode>> {
  const refsInScope = (operation: SealedOperation): "sealed-operation-ref-scope" | null =>
    operation.refs.every((entry) => SEALED_REF.exec(entry.ref)?.[1] === operation.scope) ? null : "sealed-operation-ref-scope";
  const verified = await verifyScopeStatement(ctx, strict, "groundnote-sealed-op", signed, refsInScope);
  if (verified.ok) return verified;
  return { ok: false, code: verified.code === "sealed-not-a-signer" ? "sealed-operation-signer" : verified.code };
}

/** Milliseconds of an instant, or null: a value `Date.parse` cannot read never passes a bound (fail-closed). */
function instantMs(value: string | Date): number | null {
  const ms = typeof value === "string" ? Date.parse(value) : value.getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * `not_after` at most `min(maxDays, OPERATION_MAX_DAYS)` days after `now` and after the signed `created_at`, and
 * `created_at` at most `FUTURE_SKEW_MS` after `now`; every refusal, an unreadable instant included, is the one code
 * `sealed-operation-lifetime` (R9). Instants are `Z` instants (`Instant`), so the comparison is in UTC.
 */
export function operationLifetime(
  op: Pick<SealedOperation, "not_after" | "created_at">,
  now: Date,
  maxDays: number = OPERATION_MAX_DAYS,
): { ok: true } | Failure<"sealed-operation-lifetime"> {
  if (!Number.isInteger(maxDays) || maxDays < 1) throw new RangeError("sealed: operation lifetime of less than one whole day");
  const bound = Math.min(maxDays, OPERATION_MAX_DAYS) * DAY_MS;
  const notAfter = instantMs(op.not_after);
  const createdAt = instantMs(op.created_at);
  const clock = instantMs(now);
  if (notAfter === null || createdAt === null || clock === null) return { ok: false, code: "sealed-operation-lifetime" };
  if (notAfter - clock > bound || notAfter - createdAt > bound || createdAt - clock > FUTURE_SKEW_MS) return { ok: false, code: "sealed-operation-lifetime" };
  return { ok: true };
}

/** A revocation or confirmation dated beyond the clock plus 5 minutes, or not readable as an instant, is refused (16.8). */
export function notInFuture(at: string, now: Date): { ok: true } | Failure<"sealed-statement-future"> {
  const atMs = instantMs(at);
  const clock = instantMs(now);
  if (atMs === null || clock === null || atMs - clock > FUTURE_SKEW_MS) return { ok: false, code: "sealed-statement-future" };
  return { ok: true };
}

export type RevocationState = "open" | "locked" | "deleted";

/**
 * The state of `sid` in `scope` (P14): a `delete` holds forever; otherwise the `lock` or `unlock` with the greatest `at`,
 * `lock` on a tie, so two statements of one instant never open a sid. A sid is named per scope, and the holder keeps one
 * revocation file for every scope it serves (4d-2), so revocations of another scope are left out: an `unlock` of B never
 * opens the same sid of A, and a `lock` of B never binds it.
 */
export function revocationState(revocations: readonly SealedStatementOf<"groundnote-sealed-revoke">[], scope: SealedScopeName, sid: SealedSid): RevocationState {
  let latest: { at: number; action: "lock" | "unlock" } | null = null;
  for (const revocation of revocations) {
    if (revocation.scope !== scope || revocation.target !== sid) continue;
    if (revocation.action === "delete") return "deleted";
    if (revocation.action === "revoke-op") continue;
    const at = Date.parse(revocation.at);
    if (latest === null || at > latest.at || (at === latest.at && revocation.action === "lock")) latest = { at, action: revocation.action };
  }
  return latest?.action === "lock" ? "locked" : "open";
}
