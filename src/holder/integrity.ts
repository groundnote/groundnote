import { createHash } from "node:crypto";
import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { FUTURE_SKEW_MS, parseSignedStatement, type PinnedEpoch } from "../sealed/chain.js";
import { REPORT_MAX_AGE_MS, type ReportMissingReason } from "../sealed/integrity-report.js";
import { sshFingerprint } from "../sealed/ssh-signature.js";
import { compareIntegrity, manifestEpochs, manifestSeq, verifyManifestScope, type EpochAnswer, type ManifestContext, type ManifestMark, type ManifestScopeCode, type PinnedHash } from "../sealed/manifest.js";
import type { IntegrityField, RecipientSet, SealedManifest, SshPublicKey, StrictRecipientSet } from "../sealed/statements.js";
import { IntegrityReport, ManifestSignature, ManifestText } from "../sealed/statements.js";

/**
 * The holder's check of the integrity manifest (docs/architecture.md §16.16, 4f-1e-1): the answer of
 * `GET /keyholder/v1/integrity` against the own instance, clock, last accepted manifest and pins, in the order of R1,
 * the first deviation deciding. Pure apart from the signature check, whose spawn function comes from the caller; the
 * request, the stop, the events, `manifest.json` and the 2 hours of b8 are the caller's (4f-1e-2).
 */

const NAMESPACE = "groundnote-sealed-manifest";
const MISSING_REASONS = ["absent", "stale", "unreadable", "writable"] as const satisfies readonly ReportMissingReason[];

const IntegrityAnswer = z
  .object({
    instance: ScopeName,
    report: IntegrityReport.nullable(),
    manifest: z.object({ statement: ManifestText, signatures: z.array(ManifestSignature) }).strict().nullable(),
  })
  .strict();
const MissingAnswer = z.object({ error: z.literal("sealed-manifest-report-missing"), reason: z.enum(MISSING_REASONS) }).strict();
/** Another request of the same holder held its place of the channel's spawn budget (#414): no verdict on the manifest. */
const BusyAnswer = z.object({ error: z.literal("keyholder-busy") }).strict();

/** What the request gave: a transport error (no connection, no TLS, the deadline of 4d-2) or a status with its JSON body. */
export type IntegrityFetch = { kind: "transport" } | { kind: "answer"; status: number; body: unknown };

/** One served scope with the holder's own pin history per tier, as `PinStore.history` gives it. */
export interface ServedPins {
  scope: string;
  strict: readonly PinnedEpoch[];
  standard: readonly PinnedEpoch[];
}

export interface IntegrityInput {
  ctx: ManifestContext;
  fetched: IntegrityFetch;
  /** The `seq` and hash of `manifest.json`; null after a fresh state, so the first manifest at `ok` binds (b2). */
  last: ManifestMark | null;
  served: readonly ServedPins[];
  /** Keys that never count as a manifest signer beside the pinned recipients' `signing_key`: the holders' `auth_key`. */
  holderKeys: readonly SshPublicKey[];
}

export type IntegrityCode = "sealed-manifest-mismatch" | "sealed-manifest-report-missing" | "sealed-manifest-seq" | "sealed-manifest-scope-signature";

/** The fixed reasons of a deviation (R8): never a text of the host. */
export type IntegrityReason = "answer" | "instance" | "epoch" | "values" | "none" | "missing" | ReportMissingReason | ManifestScopeCode | null;

export type IntegrityOutcome =
  | { result: "ok"; manifest: { seq: number; at: string; sha256: string }; repeat: boolean }
  /** The gate stays closed without a stop (b1, R14, S25); the scopes are the holder's own names, never the host's. */
  | { result: "wait"; scopes: string[] }
  /**
   * `fields` are field names, never a value of the host (R8). `verified`: whether a counting signature over the manifest
   * was checked before the deviation; a `seq` or `values` deviation of an unverified manifest stops all the same.
   */
  | { result: "deviation"; code: IntegrityCode; reason: IntegrityReason; fields: IntegrityField[]; verified: boolean }
  /** No verdict: a transport error, a `503` whose body is exactly `{error: "keyholder-busy"}` (#414), or `timeout` where `ssh-keygen` was killed before it answered (4f-1e-2b-1 point 8). */
  | { result: "failed"; cause?: "timeout" | "busy" };

/** The strict tier decides stop or wait at the signature; a standard tier `behind` or `ahead` only adds a wait (R1). */
interface ScopeState {
  strict: "equal" | "behind" | "ahead" | "unnamed";
  standardWaits: boolean;
}

function deviation(code: IntegrityCode, reason: IntegrityReason, fields: IntegrityField[] = [], verified = false): IntegrityOutcome {
  return { result: "deviation", code, reason, fields, verified };
}

const hashes = (history: readonly PinnedEpoch[]): PinnedHash[] => history.map((pin) => ({ epoch: pin.set.epoch, sha256: pin.sha256 }));
const isStrict = (pin: PinnedEpoch): pin is PinnedEpoch<StrictRecipientSet> => pin.set.tier === "strict";
function newest<P extends PinnedEpoch>(history: readonly P[]): P | undefined {
  return history.reduce<P | undefined>((top, pin) => (top === undefined || pin.set.epoch > top.set.epoch ? pin : top), undefined);
}
/** A fork in either tier is the deviation; a strict tier the manifest does not name is `unnamed`. */
function scopeState(manifest: SealedManifest, pins: ServedPins): ScopeState | "fork" {
  const answers = manifestEpochs(manifest, pins.scope, { strict: hashes(pins.strict), standard: hashes(pins.standard) });
  if (answers.strict === "fork" || answers.standard === "fork") return "fork";
  const named = manifest.epochs.some((entry) => entry.scope === pins.scope && entry.tier === "strict");
  const strict: Exclude<EpochAnswer, "fork"> | "unnamed" = !named || answers.strict === null ? "unnamed" : answers.strict;
  return { strict, standardWaits: answers.standard === "behind" || answers.standard === "ahead" };
}

/** Steps 1 and 2: the answer's form, the instances, the report's `at` by the own clock; the parsed manifest or the end. */
function readAnswer(input: IntegrityInput): IntegrityOutcome | { report: IntegrityReport; manifest: SealedManifest; bytes: Buffer; signatures: ManifestSignature[] } {
  const { fetched, ctx } = input;
  if (fetched.kind === "transport") return { result: "failed" };
  if (fetched.status === 503) {
    if (BusyAnswer.safeParse(fetched.body).success) return { result: "failed", cause: "busy" };
    const missing = MissingAnswer.safeParse(fetched.body);
    return missing.success ? deviation(missing.data.error, missing.data.reason) : deviation("sealed-manifest-mismatch", "answer");
  }
  const parsed = fetched.status === 200 ? IntegrityAnswer.safeParse(fetched.body) : undefined;
  if (parsed?.success !== true || parsed.data.instance !== ctx.instance) return deviation("sealed-manifest-mismatch", "answer");
  if (input.served.length === 0) return { result: "wait", scopes: [] };
  const { report, manifest } = parsed.data;
  if (report === null) return deviation("sealed-manifest-mismatch", "answer");
  if (manifest === null) return deviation("sealed-manifest-scope-signature", "none");
  if (new Set(manifest.signatures.map((entry) => entry.scope)).size !== manifest.signatures.length) return deviation("sealed-manifest-mismatch", "answer");
  const bytes = Buffer.from(manifest.statement, "utf8");
  const statement = parseSignedStatement(NAMESPACE, bytes);
  if (!statement.ok) return deviation("sealed-manifest-mismatch", "answer");
  if (statement.statement.instance !== ctx.instance) return deviation("sealed-manifest-mismatch", "instance");
  const age = ctx.now.getTime() - Date.parse(report.at);
  if (!Number.isFinite(age) || age > REPORT_MAX_AGE_MS || -age > FUTURE_SKEW_MS) return deviation("sealed-manifest-report-missing", "stale");
  return { report, manifest: statement.statement, bytes, signatures: manifest.signatures };
}

/** The `signing_key` of every recipient the newest pins of the served scopes name; none of them signs a manifest. */
function pinnedHolderKeys(served: readonly ServedPins[]): SshPublicKey[] {
  const sets: RecipientSet[] = served.flatMap((pins) => [newest(pins.strict), newest(pins.standard)].flatMap((pin) => (pin === undefined ? [] : [pin.set])));
  return sets.flatMap((set) => set.recipients.flatMap((recipient) => ("signing_key" in recipient ? [recipient.signing_key] : [])));
}

/**
 * Step 5 for one named served scope `equal` or `behind` (R11/S19, R14): the signature against the signers of the strict
 * epoch the manifest names; invalid or missing at `equal`, or invalid at `behind`, is the deviation; at `behind` one
 * missing, or by a signer the newest pinned strict epoch no longer names, is a wait.
 */
async function scopeSignature(input: IntegrityInput, manifest: SealedManifest, bytes: Buffer, signatures: readonly ManifestSignature[], pins: ServedPins, state: "equal" | "behind"): Promise<IntegrityOutcome | "counted" | "wait"> {
  const entry = manifest.epochs.find((candidate) => candidate.scope === pins.scope && candidate.tier === "strict");
  const strict = pins.strict.filter(isStrict);
  const named = strict.find((pin) => pin.set.epoch === entry?.epoch);
  const top = newest(strict);
  if (named === undefined || top === undefined) throw new Error("holder: a named strict epoch outside the own pin history passed the epoch check");
  const signature = signatures.find((candidate) => candidate.scope === pins.scope);
  if (signature === undefined) return state === "equal" ? deviation("sealed-manifest-scope-signature", "missing") : "wait";
  const holderKeys = [...input.holderKeys, ...pinnedHolderKeys(input.served)];
  const verified = await verifyManifestScope(input.ctx, named, named.set.signers, holderKeys, bytes, signature.signature);
  if (!verified.ok) return "timeout" in verified ? { result: "failed", cause: "timeout" } : deviation("sealed-manifest-scope-signature", verified.code);
  const counts = top.set.signers.some((signer) => sshFingerprint(signer.key) === verified.signer.fingerprint);
  return counts ? "counted" : "wait";
}

/** The check of 16.16 4f-1e in the order of R1; `ok` only with every served scope named and `equal` in both tiers and the values equal. */
export async function checkIntegrity(input: IntegrityInput): Promise<IntegrityOutcome> {
  const read = readAnswer(input);
  if ("result" in read) return read;
  const { report, manifest, bytes, signatures } = read;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const seq = manifestSeq(input.last, { seq: manifest.seq, sha256 });
  if (!seq.ok) return deviation(seq.code, null);
  const states: [ServedPins, ScopeState][] = [];
  for (const pins of input.served) {
    const state = scopeState(manifest, pins);
    if (state === "fork") return deviation("sealed-manifest-mismatch", "epoch");
    states.push([pins, state]);
  }
  const waits = new Set<string>();
  let checked = 0;
  // A timeout is no verdict: the other scopes and the values go on, and a deviation found there stops (S1 of the review).
  let timedOut = false;
  for (const [pins, state] of states) {
    if (state.standardWaits || state.strict === "behind") waits.add(pins.scope);
    if (state.strict !== "equal" && state.strict !== "behind") {
      waits.add(pins.scope);
      continue;
    }
    const answer = await scopeSignature(input, manifest, bytes, signatures, pins, state.strict);
    if (typeof answer !== "string" && answer.result === "failed") {
      timedOut = true;
      continue;
    }
    if (typeof answer !== "string") return checked > 0 && answer.result === "deviation" ? { ...answer, verified: true } : answer;
    if (answer === "counted") checked += 1;
    if (answer === "wait") waits.add(pins.scope);
  }
  const values = compareIntegrity(report, manifest);
  if (!values.ok) return deviation(values.code, "values", values.fields, checked > 0);
  if (timedOut) return { result: "failed", cause: "timeout" };
  if (waits.size > 0 || checked === 0) return { result: "wait", scopes: [...waits].sort() };
  return { result: "ok", manifest: { seq: manifest.seq, at: manifest.at, sha256 }, repeat: seq.repeat };
}
