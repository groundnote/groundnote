import { createHash } from "node:crypto";
import { parseSignedStatement, verifyScopeStatement } from "../sealed/chain.js";
import { blobStrictEpoch, DATES_NAMESPACE, datesEpochCovers, datesMatch, type DatedVersion } from "../sealed/dates.js";
import { parseEnvelope, type SealedEnvelope } from "../sealed/envelope.js";
import type { RecipientSet, SealedDates } from "../sealed/statements.js";
import type { DecryptCode, DecryptPort } from "./decrypt.js";
import type { DatePin, OpenedState } from "./state.js";

/**
 * The checks of a served blob that the verification of 4e-2 and the release of 4i-3 share (docs/architecture.md §16.18,
 * "What the code gives the cut", item 8): the date pin and a new `SealedDates` (4e-1b, S11), and the own unwrap whose
 * plaintext is zeroed whatever the outcome.
 */

/** A version's `SealedDates` as the host serves it: the signed text and the armored signature, verbatim. */
export interface ServedDates {
  statement: string;
  signature: string;
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** S11: a pinned version needs exactly the pinned statement, and the served days must be its days. */
export function pinnedDates(version: DatedVersion, dates: ServedDates | null, pin: DatePin): boolean {
  if (dates === null || sha256(dates.statement) !== pin.sha256) return false;
  const parsed = parseSignedStatement(DATES_NAMESPACE, Buffer.from(dates.statement, "utf8"));
  return parsed.ok && datesMatch(parsed.statement, version);
}

/** `defer`: the statement names a strict epoch above the own newest pin; `retry`: `ssh-keygen` could not be started. */
export type DatesCheck = { ok: true } | { ok: false } | { ok: "defer"; epoch: number } | { ok: "retry" };

/**
 * A statement of a version not pinned (4e-1b): canonical, naming this instance and the served version, not below the
 * blob's strict epoch (S5); one above the own strict pin is `defer`, an epoch absent from the own history (voided)
 * fails; then the signature by a signer of that epoch. An `ssh-keygen` that cannot be started is `retry`.
 */
export async function newDates(ctx: { keygen: string; instance: string; state: Pick<OpenedState, "pinStore"> }, version: DatedVersion, set: RecipientSet, dates: ServedDates): Promise<DatesCheck> {
  const bytes = Buffer.from(dates.statement, "utf8");
  const parsed = parseSignedStatement(DATES_NAMESPACE, bytes);
  if (!parsed.ok || !datesMatch(parsed.statement, version) || !datesEpochCovers(parsed.statement, blobStrictEpoch(set))) return { ok: false };
  const statement: SealedDates = parsed.statement;
  const history = ctx.state.pinStore(version.scope).history("strict");
  if (statement.strict_epoch > (history.at(-1)?.set.epoch ?? 0)) return { ok: "defer", epoch: statement.strict_epoch };
  const epoch = history.find((pin) => pin.set.epoch === statement.strict_epoch)?.set;
  if (epoch?.tier !== "strict") return { ok: false };
  try {
    const verified = await verifyScopeStatement({ keygen: ctx.keygen, instance: ctx.instance, scope: version.scope }, epoch, DATES_NAMESPACE, { bytes, signature: dates.signature });
    return { ok: verified.ok };
  } catch (error) {
    if (passingSshFailure(error)) return { ok: "retry" };
    // A failure after `ssh-keygen` started (a write to its stdin) is no proof of a passing state: a finding (fail-closed).
    if (error instanceof Error && "code" in error) return { ok: false };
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

/** The own unwrap through the port; `use` sees the padded plaintext, which is zeroed once it returns or throws. */
export async function withPlaintext<T>(decrypt: DecryptPort, blob: Uint8Array, sizeBucket: number, signal: AbortSignal | undefined, use: (plain: Buffer) => T): Promise<{ ok: true; value: T } | { ok: false; code: DecryptCode }> {
  const result = await decrypt(blob, sizeBucket, signal);
  if (!result.ok) return result;
  try {
    return { ok: true, value: use(result.plain) };
  } finally {
    result.plain.fill(0);
  }
}

/** The envelope of a padded plaintext of exactly `sizeBucket` bytes, or null; `v` is checked by the schema. */
export function envelopeOf(plain: Buffer, sizeBucket: number): SealedEnvelope | null {
  if (plain.length !== sizeBucket) return null;
  const parsed = parseEnvelope(plain);
  return parsed.ok ? parsed.envelope : null;
}
