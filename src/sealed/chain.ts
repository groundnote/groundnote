import { createHash } from "node:crypto";
import type { HolderId, RecipientSet, SealedNamespace, SealedSigner, SealedStatementOf, SignerRole, SshFingerprint, SshPublicKey, StandardRecipientSet, StrictRecipientSet } from "./statements.js";
import { SEALED_STATEMENTS, sshKeyBlob } from "./statements.js";
import type { SshSignatureCode } from "./ssh-signature.js";
import { verifySshSignature } from "./ssh-signature.js";

/**
 * Recipient chains, their epochs and pinning (docs/architecture.md §16.5, proposal §4.6, D420), as functions without
 * storage: the caller passes what it has pinned and stores what these functions accept.
 */

export interface SealedContext {
  /** Absolute path of `ssh-keygen` (`resolveSshKeygen`). */
  keygen: string;
  instance: string;
  scope: string;
}

/** A statement as a signer or holder signed it: the exact bytes and the armored SSH signature over them. */
export interface SignedBytes {
  bytes: Uint8Array;
  signature: string;
}

export type StatementCode = "sealed-statement-not-canonical" | "sealed-statement-invalid" | "sealed-wrong-instance" | "sealed-wrong-scope";
export type EpochCode = StatementCode | SshSignatureCode | "sealed-fingerprint-mismatch" | "sealed-epoch-not-next" | "sealed-chain-unpinned" | "sealed-strict-epoch-mismatch";
export type PinConfirmCode = StatementCode | SshSignatureCode | "sealed-pin-confirm-mismatch" | "sealed-pin-confirm-not-interactive";
export interface Failure<C> {
  ok: false;
  code: C;
}

const VERIFIED: unique symbol = Symbol("sealed-verified");

/** An epoch whose bytes, binding, number and signature were checked; only `verifyNextEpoch` makes one. */
export interface VerifiedEpoch {
  readonly [VERIFIED]: true;
  set: RecipientSet;
  /** The canonical text, as stored and as hashed into `set_sha256`. */
  text: string;
  setSha256: string;
  /** The pinned epoch before it in the same chain; null for epoch 1. */
  previous: RecipientSet | null;
  /** Strict epoch 1 is signed by one of its own signers and pinned by trust on first use (D420). */
  bootstrap: boolean;
  /** Where the interactive holder that confirms the pin stands: the previous epoch, else the pinned strict epoch. */
  confirmers: RecipientSet | null;
  signer: { fingerprint: SshFingerprint; role: SignerRole };
  /** The signers the signature was checked against: the previous strict epoch, its own at epoch 1, the pinned one for standard. */
  checkedAgainst: SealedSigner[];
}

/** A `SealedPinConfirm` checked against the epoch it confirms; only `verifyPinConfirm` makes one. */
export interface VerifiedPinConfirm {
  readonly [VERIFIED]: true;
  holder: HolderId;
  tier: RecipientSet["tier"];
  epoch: number;
  setSha256: string;
}

export interface PinnedChains {
  strict?: StrictRecipientSet;
  standard?: StandardRecipientSet;
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** What a person compares: the full SHA-256 of the recipient string, in hex (D420). */
export function recipientFingerprint(recipient: string): string {
  return sha256Hex(Buffer.from(recipient, "utf8"));
}

/**
 * The one serialization a statement is signed in: JSON without whitespace, object keys sorted by UTF-16 code units,
 * strings and numbers as `JSON.stringify` writes them. Built as text, so a key `__proto__` stays a key.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonicalJson(inner)}`).join(",")}}`;
  }
  const text = JSON.stringify(value);
  if (typeof text !== "string") throw new TypeError("canonicalJson: not a JSON value");
  return text;
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Parses signed bytes as the statement of `namespace`. Refused as not canonical: invalid UTF-8, a byte-order mark,
 * whitespace, a duplicate key, another key order or number form, anything whose canonical text differs from the bytes.
 */
export function parseSignedStatement<N extends SealedNamespace>(
  namespace: N,
  bytes: Uint8Array,
): { ok: true; statement: SealedStatementOf<N>; text: string } | Failure<"sealed-statement-not-canonical" | "sealed-statement-invalid"> {
  let text: string;
  let value: unknown;
  try {
    text = STRICT_UTF8.decode(bytes);
    value = JSON.parse(text);
  } catch {
    return { ok: false, code: "sealed-statement-not-canonical" };
  }
  if (canonicalJson(value) !== text) return { ok: false, code: "sealed-statement-not-canonical" };
  const parsed = SEALED_STATEMENTS[namespace].safeParse(value);
  if (!parsed.success) return { ok: false, code: "sealed-statement-invalid" };
  return { ok: true, statement: parsed.data as SealedStatementOf<N>, text };
}

/** The role of the key `verifySshSignature` matched; it picks only from `signers`, so a miss is a bug, not an answer. */
function roleOf(signers: readonly SealedSigner[], key: SshPublicKey): SignerRole {
  const signer = signers.find((candidate) => candidate.key === key);
  if (signer === undefined) throw new Error("sealed: verified key is not among the signers it was checked against");
  return signer.role;
}

function bindingCode(statement: { instance: string; scope?: string }, ctx: SealedContext): StatementCode | null {
  if (statement.instance !== ctx.instance) return "sealed-wrong-instance";
  if (statement.scope !== undefined && statement.scope !== ctx.scope) return "sealed-wrong-scope";
  return null;
}

function nextEpochSource(set: RecipientSet, pinned: PinnedChains):
  | { ok: true; previous: RecipientSet | null; signers: StrictRecipientSet["signers"]; confirmers: RecipientSet | null }
  | Failure<EpochCode> {
  if (set.tier === "strict") {
    const previous = pinned.strict ?? null;
    if (set.epoch !== (previous?.epoch ?? 0) + 1) return { ok: false, code: "sealed-epoch-not-next" };
    return { ok: true, previous, signers: previous?.signers ?? set.signers, confirmers: previous };
  }
  const strict = pinned.strict;
  if (strict === undefined) return { ok: false, code: "sealed-chain-unpinned" };
  if (set.strict_epoch !== strict.epoch) return { ok: false, code: "sealed-strict-epoch-mismatch" };
  const previous = pinned.standard ?? null;
  if (set.epoch !== (previous?.epoch ?? 0) + 1) return { ok: false, code: "sealed-epoch-not-next" };
  return { ok: true, previous, signers: strict.signers, confirmers: previous ?? strict };
}

/**
 * Checks the next epoch of a chain against what is pinned: canonical bytes, `instance` and `scope`, fingerprints,
 * exactly previous + 1, and a signature (namespace `groundnote-sealed-set`) by a signer of the strict chain: of its
 * previous epoch for strict, of the strict epoch named in `strict_epoch`, which must be the pinned one, for standard.
 */
export async function verifyNextEpoch(ctx: SealedContext, pinned: PinnedChains, signed: SignedBytes): Promise<{ ok: true; epoch: VerifiedEpoch } | Failure<EpochCode>> {
  const parsed = parseSignedStatement("groundnote-sealed-set", signed.bytes);
  if (!parsed.ok) return parsed;
  const set = parsed.statement;
  const binding = bindingCode(set, ctx);
  if (binding !== null) return { ok: false, code: binding };
  if (set.recipients.some((recipient) => recipient.fingerprint !== recipientFingerprint(recipient.recipient))) {
    return { ok: false, code: "sealed-fingerprint-mismatch" };
  }
  const source = nextEpochSource(set, pinned);
  if (!source.ok) return source;
  const verified = await verifySshSignature({
    keygen: ctx.keygen,
    namespace: "groundnote-sealed-set",
    message: signed.bytes,
    signature: signed.signature,
    signers: source.signers.map((signer) => signer.key),
  });
  if (!verified.ok) return verified;
  const role = roleOf(source.signers, verified.key);
  return {
    ok: true,
    epoch: {
      [VERIFIED]: true,
      set,
      text: parsed.text,
      setSha256: sha256Hex(signed.bytes),
      previous: source.previous,
      bootstrap: set.tier === "strict" && source.previous === null,
      confirmers: source.confirmers,
      signer: { fingerprint: verified.fingerprint, role },
      checkedAgainst: source.signers,
    },
  };
}

type ScopeNamespace = "groundnote-sealed-confirm" | "groundnote-sealed-seal" | "groundnote-sealed-dismiss" | "groundnote-sealed-revoke";

/** A signer's statement of the scope; checked only against the pinned strict chain, never a standard one (S4). */
export async function verifyScopeStatement<N extends ScopeNamespace>(
  ctx: SealedContext,
  strict: StrictRecipientSet,
  namespace: N,
  signed: SignedBytes,
): Promise<{ ok: true; statement: SealedStatementOf<N>; signer: { fingerprint: SshFingerprint; role: SignerRole } } | Failure<StatementCode | SshSignatureCode>> {
  const parsed = parseSignedStatement(namespace, signed.bytes);
  if (!parsed.ok) return parsed;
  const binding = bindingCode(parsed.statement, ctx);
  if (binding !== null) return { ok: false, code: binding };
  const verified = await verifySshSignature({
    keygen: ctx.keygen,
    namespace,
    message: signed.bytes,
    signature: signed.signature,
    signers: strict.signers.map((signer) => signer.key),
  });
  if (!verified.ok) return verified;
  const role = roleOf(strict.signers, verified.key);
  return { ok: true, statement: parsed.statement, signer: { fingerprint: verified.fingerprint, role } };
}

/**
 * The interactive holder's `SealedPinConfirm` for `epoch`: same tier, epoch and set hash, signed by the `signing_key`
 * of an interactive holder of `epoch.confirmers`, so never by a key the new epoch itself brings in.
 */
export async function verifyPinConfirm(ctx: SealedContext, epoch: VerifiedEpoch, signed: SignedBytes): Promise<{ ok: true; confirm: VerifiedPinConfirm } | Failure<PinConfirmCode>> {
  const parsed = parseSignedStatement("groundnote-sealed-pin", signed.bytes);
  if (!parsed.ok) return parsed;
  const confirm = parsed.statement;
  const binding = bindingCode(confirm, ctx);
  if (binding !== null) return { ok: false, code: binding };
  if (confirm.tier !== epoch.set.tier || confirm.epoch !== epoch.set.epoch || confirm.set_sha256 !== epoch.setSha256) {
    return { ok: false, code: "sealed-pin-confirm-mismatch" };
  }
  const holder = epoch.confirmers?.recipients.find((recipient) => recipient.holder === confirm.holder);
  if (holder?.kind !== "interactive") return { ok: false, code: "sealed-pin-confirm-not-interactive" };
  const verified = await verifySshSignature({
    keygen: ctx.keygen,
    namespace: "groundnote-sealed-pin",
    message: signed.bytes,
    signature: signed.signature,
    signers: [holder.signing_key],
  });
  if (!verified.ok) return verified;
  return { ok: true, confirm: { [VERIFIED]: true, holder: confirm.holder, tier: confirm.tier, epoch: confirm.epoch, setSha256: confirm.set_sha256 } };
}

export type PinDecision =
  | { action: "pin"; ground: "first-use-confirmed" | "recovery-signer" | "holder-confirmed" | "person-confirmed-here" }
  | { action: "ask-person"; ground: "first-use" | "interactive-window"; signers: SignerView }
  | { action: "wait-for-confirm" }
  | { action: "refuse"; code: "sealed-interactive-removal-needs-recovery" | "sealed-signer-change-needs-recovery" };

/** What the first-use window, the holder window and the CLI show of the signers, each with its role (16.5). */
export interface SignerView {
  before: SealedSigner[];
  after: SealedSigner[];
}

/** Strict: the previous epoch's signers (none at epoch 1) and the new ones; standard: the strict signers it was checked against. */
export function signerView(epoch: VerifiedEpoch): SignerView {
  if (epoch.set.tier === "standard") return { before: epoch.checkedAgainst, after: epoch.checkedAgainst };
  return { before: epoch.previous?.tier === "strict" ? epoch.previous.signers : [], after: epoch.set.signers };
}

function signerId(signer: SealedSigner): string {
  return `${signer.role}:${sshKeyBlob(signer.key).toString("hex")}`;
}

/**
 * The signers `next` adds and removes against `previous`, a key with another role counting as both, keys compared by
 * their blob. The holder window and the CLI show both lists with roles for every epoch (16.5); an online signer's epoch
 * with a change is refused, so only the recovery signer can change who signs.
 */
export function signerChanges(previous: RecipientSet, next: RecipientSet): { added: SealedSigner[]; removed: SealedSigner[] } {
  const before = previous.tier === "strict" ? previous.signers : [];
  const after = next.tier === "strict" ? next.signers : [];
  const beforeIds = new Set(before.map(signerId));
  const afterIds = new Set(after.map(signerId));
  return { added: after.filter((signer) => !beforeIds.has(signerId(signer))), removed: before.filter((signer) => !afterIds.has(signerId(signer))) };
}

function sameKey(a: SshPublicKey, b: SshPublicKey): boolean {
  return sshKeyBlob(a).equals(sshKeyBlob(b));
}

/** An interactive holder of `previous` that `next` no longer lists with the same recipient and signing key. */
function removesInteractive(previous: RecipientSet, next: RecipientSet): boolean {
  return previous.recipients.some(
    (old) =>
      old.kind === "interactive" &&
      !next.recipients.some((now) => now.kind === "interactive" && now.holder === old.holder && now.recipient === old.recipient && sameKey(now.signing_key, old.signing_key)),
  );
}

/**
 * Whether `holder` (null: the CLI, which never confirms) may pin a verified epoch (proposal §4.6, D420). Strict epoch 1: only after a
 * person compared the fingerprints (first use). An epoch of a recovery signer: at once (the ceremony's exception). An
 * online signer's epoch that removes an interactive holder or changes the signers (a key or a role): never. Otherwise only with a `SealedPinConfirm` of an
 * interactive holder, which that holder signs after the person confirmed in its own window.
 */
export function pinDecision(
  epoch: VerifiedEpoch,
  holder: HolderId | null,
  evidence: { personConfirmed: boolean; confirm?: VerifiedPinConfirm },
): PinDecision {
  if (epoch.bootstrap) {
    return evidence.personConfirmed ? { action: "pin", ground: "first-use-confirmed" } : { action: "ask-person", ground: "first-use", signers: signerView(epoch) };
  }
  if (epoch.signer.role === "recovery") return { action: "pin", ground: "recovery-signer" };
  if (epoch.previous !== null && removesInteractive(epoch.previous, epoch.set)) {
    return { action: "refuse", code: "sealed-interactive-removal-needs-recovery" };
  }
  if (epoch.previous !== null) {
    const changes = signerChanges(epoch.previous, epoch.set);
    if (changes.added.length > 0 || changes.removed.length > 0) return { action: "refuse", code: "sealed-signer-change-needs-recovery" };
  }
  const confirm = evidence.confirm;
  if (confirm?.tier === epoch.set.tier && confirm.epoch === epoch.set.epoch && confirm.setSha256 === epoch.setSha256) {
    return { action: "pin", ground: "holder-confirmed" };
  }
  const interactiveHere = epoch.confirmers?.recipients.some((recipient) => recipient.kind === "interactive" && recipient.holder === holder) ?? false;
  if (!interactiveHere) return { action: "wait-for-confirm" };
  return evidence.personConfirmed ? { action: "pin", ground: "person-confirmed-here" } : { action: "ask-person", ground: "interactive-window", signers: signerView(epoch) };
}

export type Tier = RecipientSet["tier"];

/** The chain a blob goes to: `max(scope tier, kind min_tier)` (16.5). */
export function chainFor(scopeTier: Tier, minTier: "strict" | undefined): Tier {
  return minTier === "strict" ? "strict" : scopeTier;
}

/** The holder's own floor check: a `standard` blob of a kind the pinned strict chain floors is refused, whatever the config says. */
export function blobTierAllowed(strict: StrictRecipientSet, kind: string, tier: Tier): { ok: true } | Failure<"sealed-kind-floor"> {
  if (tier === "standard" && Object.hasOwn(strict.kind_floors, kind)) return { ok: false, code: "sealed-kind-floor" };
  return { ok: true };
}

