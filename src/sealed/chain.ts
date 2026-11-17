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
export type EpochCode = StatementCode | SshSignatureCode | "sealed-fingerprint-mismatch" | "sealed-epoch-not-next" | "sealed-chain-unpinned" | "sealed-strict-epoch-mismatch" | "sealed-chain-fork";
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
  /** The pinned epoch it builds on in the same chain: the one before it, for a rebase its `base` (D423); null for epoch 1 and base 0. */
  previous: RecipientSet | null;
  /** Strict epoch 1 (and a strict rebase on base 0) is signed by one of its own signers and pinned by trust on first use (D420). */
  bootstrap: boolean;
  /**
   * Where the interactive holder that confirms the pin stands: `previous`, for standard without one the pinned strict
   * epoch, for a bootstrap the epoch itself, whose confirmation is evidence for the host, not a trust anchor (D423).
   */
  confirmers: RecipientSet;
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

/** A pinned epoch with the SHA-256 of its signed bytes, so another epoch under the same number is a fork (D423). */
export interface PinnedEpoch<S extends RecipientSet = RecipientSet> {
  set: S;
  sha256: string;
}

export interface PinnedChains {
  strict?: PinnedEpoch<StrictRecipientSet>;
  standard?: PinnedEpoch<StandardRecipientSet>;
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** `set_sha256` of an epoch: the SHA-256 of its signed (canonical) bytes. */
export function epochSha256(signed: Uint8Array | string): string {
  return sha256Hex(signed);
}

/** The epoch `set` builds on: `supersedes.base` for a rebase, else the one before it (D423). */
export function baseOf(set: RecipientSet): number {
  return set.supersedes?.base ?? set.epoch - 1;
}

/**
 * Whether `set` contradicts the pinned epoch of its chain (D423, `sealed-chain-fork`): another hash under the pinned
 * number, a rebase whose voided range covers the pin, or a rebase on the pinned number with another `base_sha256`.
 */
export function chainFork(pinned: PinnedEpoch | undefined, set: RecipientSet, sha256: string): boolean {
  if (pinned === undefined) return false;
  const at = pinned.set.epoch;
  if (set.epoch === at) return sha256 !== pinned.sha256;
  const supersedes = set.supersedes;
  if (supersedes === undefined) return false;
  if (supersedes.base < at && at < set.epoch) return true;
  return supersedes.base === at && supersedes.base_sha256 !== pinned.sha256;
}

/** One stored epoch of a chain and the rebase that voided it (null: it counts). */
export type ChainEntry<T extends PinnedEpoch> = T & { voidedBy: number | null };

/**
 * The epochs of one chain (1 … n, in order) with what voids them (D423). A rebase must build on an epoch that counts and
 * whose hash is its `base_sha256`, and list the hashes of `base+1 … epoch−1` in order; a void is kept at the first rebase.
 */
export function effectiveChain<T extends PinnedEpoch>(epochs: readonly T[]): { ok: true; epochs: ChainEntry<T>[] } | Failure<"sealed-epoch-not-next" | "sealed-void-mismatch"> {
  const entries: ChainEntry<T>[] = [];
  for (const epoch of epochs) {
    if (epoch.set.epoch !== entries.length + 1 || epoch.set.tier !== epochs[0]?.set.tier) return { ok: false, code: "sealed-epoch-not-next" };
    const supersedes = epoch.set.supersedes;
    if (supersedes !== undefined) {
      const base = supersedes.base === 0 ? undefined : entries[supersedes.base - 1];
      if (base !== undefined && (base.voidedBy !== null || base.sha256 !== supersedes.base_sha256)) return { ok: false, code: "sealed-void-mismatch" };
      const range = entries.slice(supersedes.base, epoch.set.epoch - 1);
      if (range.length !== supersedes.voided.length || range.some((entry, i) => entry.sha256 !== supersedes.voided[i])) return { ok: false, code: "sealed-void-mismatch" };
      for (const entry of range) entry.voidedBy ??= epoch.set.epoch;
    }
    entries.push({ ...epoch, voidedBy: null });
  }
  return { ok: true, epochs: entries };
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
 * No statement nests deeper than eight, the root counting 1: the integrity manifest's `values.accounts.login[].key_files[].keys`
 * reaches exactly that (16.16), and a test of `test/sealed/manifest.test.ts` measures it. `canonicalJson` recurses, so a signed
 * text from an untrusted host or remote with thousands of brackets would overflow the stack before any check.
 */
const MAX_STATEMENT_DEPTH = 8;

/** Walks `value` with its own stack, never by recursion. */
function withinDepth(value: unknown): boolean {
  const pending: [unknown, number][] = [[value, 1]];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [item, depth] = next;
    if (item === null || typeof item !== "object") continue;
    if (depth > MAX_STATEMENT_DEPTH) return false;
    for (const inner of Object.values(item)) pending.push([inner, depth + 1]);
  }
  return true;
}

/**
 * Parses signed bytes as the statement of `namespace`. Refused as not canonical: invalid UTF-8, a byte-order mark,
 * whitespace, a duplicate key, another key order or number form, nesting deeper than any statement, anything whose
 * canonical text differs from the bytes.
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
  if (!withinDepth(value) || canonicalJson(value) !== text) return { ok: false, code: "sealed-statement-not-canonical" };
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

/** The pinned epoch `set` builds on (D423): a fork is refused, and the base must be exactly the pin (0: nothing pinned). */
function pinnedBase<S extends RecipientSet>(own: PinnedEpoch<S> | undefined, set: RecipientSet, sha256: string): { ok: true; previous: S | null } | Failure<EpochCode> {
  if (chainFork(own, set, sha256)) return { ok: false, code: "sealed-chain-fork" };
  if (baseOf(set) !== (own?.set.epoch ?? 0)) return { ok: false, code: "sealed-epoch-not-next" };
  return { ok: true, previous: own?.set ?? null };
}

function nextEpochSource(set: RecipientSet, pinned: PinnedChains, sha256: string):
  | { ok: true; previous: RecipientSet | null; signers: StrictRecipientSet["signers"]; confirmers: RecipientSet }
  | Failure<EpochCode> {
  if (set.tier === "strict") {
    const base = pinnedBase(pinned.strict, set, sha256);
    if (!base.ok) return base;
    const previous = base.previous;
    return { ok: true, previous, signers: previous?.signers ?? set.signers, confirmers: previous ?? set };
  }
  const strict = pinned.strict?.set;
  if (strict === undefined) return { ok: false, code: "sealed-chain-unpinned" };
  if (set.strict_epoch !== strict.epoch) return { ok: false, code: "sealed-strict-epoch-mismatch" };
  const base = pinnedBase(pinned.standard, set, sha256);
  if (!base.ok) return base;
  return { ok: true, previous: base.previous, signers: strict.signers, confirmers: base.previous ?? strict };
}

/**
 * Checks the next epoch of a chain against what is pinned: canonical bytes, `instance` and `scope`, fingerprints,
 * exactly pinned + 1 or a rebase on the pinned epoch (D423; a fork is `sealed-chain-fork`), and a signature (namespace `groundnote-sealed-set`) by a signer of the strict chain: of its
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
  const setSha256 = sha256Hex(signed.bytes);
  const source = nextEpochSource(set, pinned, setSha256);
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
      setSha256,
      previous: source.previous,
      bootstrap: set.tier === "strict" && source.previous === null,
      confirmers: source.confirmers,
      signer: { fingerprint: verified.fingerprint, role },
      checkedAgainst: source.signers,
    },
  };
}

type ScopeNamespace = "groundnote-sealed-confirm" | "groundnote-sealed-dates" | "groundnote-sealed-seal" | "groundnote-sealed-dismiss" | "groundnote-sealed-revoke" | "groundnote-sealed-revocation-list" | "groundnote-sealed-op";

/** How far a signed instant may lie beyond the checking clock (16.6, 16.8): one bound for confirmations, revocations and operations. */
export const FUTURE_SKEW_MS = 5 * 60 * 1000;

/**
 * A signer's statement of the scope; checked only against the pinned strict chain, never a standard one (S4). `precheck`
 * runs on the parsed, bound statement before `ssh-keygen` is spawned, so a statement that cannot pass costs no process.
 * A `strict` chain of another instance or scope than `ctx` is a caller's bug, never an answer: it would check the
 * signature against foreign signers, so it throws before anything is read.
 */
export async function verifyScopeStatement<N extends ScopeNamespace, C extends string = never>(
  ctx: SealedContext,
  strict: StrictRecipientSet,
  namespace: N,
  signed: SignedBytes,
  precheck?: (statement: SealedStatementOf<N>) => C | null,
): Promise<{ ok: true; statement: SealedStatementOf<N>; signer: { fingerprint: SshFingerprint; role: SignerRole } } | Failure<StatementCode | SshSignatureCode | C>> {
  if (strict.instance !== ctx.instance || strict.scope !== ctx.scope) throw new Error("sealed: strict chain of another instance or scope passed to verifyScopeStatement");
  const parsed = parseSignedStatement(namespace, signed.bytes);
  if (!parsed.ok) return parsed;
  const binding = bindingCode(parsed.statement, ctx);
  if (binding !== null) return { ok: false, code: binding };
  const refused = precheck?.(parsed.statement) ?? null;
  if (refused !== null) return { ok: false, code: refused };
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
 * of an interactive holder of `epoch.confirmers`, so never by a key the new epoch itself brings in, except at a bootstrap,
 * where the confirmation is the host's evidence of the first-use comparison (D423).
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
  const holder = epoch.confirmers.recipients.find((recipient) => recipient.holder === confirm.holder);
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
  | { action: "ask-person"; ground: "first-use" | "interactive-window" }
  | { action: "wait-for-confirm" }
  | { action: "refuse"; code: "sealed-interactive-removal-needs-recovery" | "sealed-signer-change-needs-recovery" };

/** What the first-use window, the holder window and the CLI show of the signers, each with its role (16.5). */
export interface SignerView {
  before: SealedSigner[];
  after: SealedSigner[];
}

/**
 * Strict: the previous epoch's signers (none at epoch 1) and the new ones. Standard: before, the signers of the strict
 * epoch its predecessor was checked against (none without a predecessor), after, the strict signers it is checked
 * against; `strictAt` gives a pinned strict epoch by number, since `PinnedChains` holds only the current one.
 */
export function signerView(epoch: VerifiedEpoch, strictAt: (epoch: number) => StrictRecipientSet | undefined): SignerView {
  const previous = epoch.previous;
  if (epoch.set.tier === "strict") return { before: previous?.tier === "strict" ? previous.signers : [], after: epoch.set.signers };
  if (previous?.tier !== "standard") return { before: [], after: epoch.checkedAgainst };
  const before = strictAt(previous.strict_epoch);
  if (before === undefined) throw new Error("sealed: the strict epoch of a pinned standard epoch is not pinned");
  return { before: before.signers, after: epoch.checkedAgainst };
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
 * Whether `holder` (null: the CLI, which never confirms) may pin a verified epoch (proposal §4.6, D420), checked against
 * `epoch.previous`, which is the `base` of a rebase (D423). Strict epoch 1: only after a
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
    return evidence.personConfirmed ? { action: "pin", ground: "first-use-confirmed" } : { action: "ask-person", ground: "first-use" };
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
  const interactiveHere = epoch.confirmers.recipients.some((recipient) => recipient.kind === "interactive" && recipient.holder === holder);
  if (!interactiveHere) return { action: "wait-for-confirm" };
  return evidence.personConfirmed ? { action: "pin", ground: "person-confirmed-here" } : { action: "ask-person", ground: "interactive-window" };
}

export type Tier = RecipientSet["tier"];

/** The age recipients of a pinned epoch in set order: the only recipients a blob of that chain goes to (16.5). */
export function encryptionRecipients(pinned: PinnedEpoch): string[] {
  return pinned.set.recipients.map((recipient) => recipient.recipient);
}

/** The chain a blob goes to: `max(scope tier, kind min_tier)` (16.5). */
export function chainFor(scopeTier: Tier, minTier: "strict" | undefined): Tier {
  return minTier === "strict" ? "strict" : scopeTier;
}

/** The holder's own floor check: a `standard` blob of a kind the pinned strict chain floors is refused, whatever the config says. */
export function blobTierAllowed(strict: StrictRecipientSet, kind: string, tier: Tier): { ok: true } | Failure<"sealed-kind-floor"> {
  if (tier === "standard" && Object.hasOwn(strict.kind_floors, kind)) return { ok: false, code: "sealed-kind-floor" };
  return { ok: true };
}

