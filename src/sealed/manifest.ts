import { createHash } from "node:crypto";
import type { Failure, PinnedEpoch } from "./chain.js";
import { canonicalJson, parseSignedStatement } from "./chain.js";
import { notInFuture } from "./operation.js";
import type { SignatureTimeout, SshSignatureCode, verifySshSignature } from "./ssh-signature.js";
import type { IntegrityReport, IntegrityValues, ManifestEpoch, SealedManifest, SealedSigner, SignerRole, SshFingerprint, SshPublicKey, StrictRecipientSet } from "./statements.js";
import { IntegrityField, MAX_MANIFEST_BYTES, sshKeyBlob } from "./statements.js";

/**
 * The pure functions of the integrity manifest (docs/architecture.md §16.16, 4f-1a): comparison with a report, the diff a
 * signer is shown, the epochs against a holder's pins, the check per scope (Q14) and the `seq` rule. No key and no I/O;
 * the signature check takes its spawn function from the caller, as the channel does (4d-1). The schemas stand in
 * `statements.ts` beside `SEALED_STATEMENTS`.
 */

const NAMESPACE = "groundnote-sealed-manifest";
const FIELDS = IntegrityField.options;

function same(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/**
 * Whether the report's values are the signed ones; another value is named only by its top-level key of `values`
 * (`fields`, R8), never by the value, so an alarm or an event carries no host content.
 */
export function compareIntegrity(report: IntegrityReport, manifest: SealedManifest): { ok: true } | (Failure<"sealed-manifest-mismatch"> & { fields: IntegrityField[] }) {
  const fields = FIELDS.filter((field) => !same(report.values[field], manifest.values[field]));
  return fields.length === 0 ? { ok: true } : { ok: false, code: "sealed-manifest-mismatch", fields };
}

export type DiffGroup = IntegrityField | "epochs";

/** `outsideStore`: a snap revision with `x`, installed from a file outside the store (S21); false everywhere else. */
export interface DiffEntry {
  key: string;
  value: unknown;
  outsideStore: boolean;
}

export interface DiffChange {
  key: string;
  before: unknown;
  after: unknown;
  outsideStore: boolean;
}

export interface GroupDiff {
  group: DiffGroup;
  added: DiffEntry[];
  removed: DiffEntry[];
  changed: DiffChange[];
}

interface Entry {
  value: unknown;
  outsideStore: boolean;
}
type Entries = Map<string, Entry>;

function keyed<T>(list: readonly T[], key: (item: T) => string, prefix = ""): [string, Entry][] {
  return list.map((item) => [`${prefix}${key(item)}`, { value: item, outsideStore: false }]);
}

function single(key: string, value: unknown): [string, Entry] {
  return [key, { value, outsideStore: false }];
}

function accountEntries(accounts: IntegrityValues["accounts"]): [string, Entry][] {
  return [
    ...keyed(accounts.uid0, (account) => account, "uid0:"),
    ...keyed(accounts.root_groups, (entry) => entry.group, "root_groups:"),
    single("sshd", accounts.sshd),
    single("ca_keys", accounts.ca_keys),
    ...keyed(accounts.login, (entry) => entry.account, "login:"),
  ];
}

function fileEntries(files: IntegrityValues["files"]): [string, Entry][] {
  return Object.entries(files).flatMap(([list, hashes]) => keyed(hashes, (file) => file.path, `${list}:`));
}

/** The entries of one group, keyed by path, account, unit, container, snap, store or (scope, tier) (S16). */
function entriesOf(group: DiffGroup, manifest: SealedManifest): Entries {
  const values = manifest.values;
  const byName = (entry: { name: string }): string => entry.name;
  const byPath = (entry: { path: string }): string => entry.path;
  const itself = (entry: string): string => entry;
  const pairs: Record<DiffGroup, () => [string, Entry][]> = {
    image: () => [single("image", values.image)],
    start: () => [single("start", values.start)],
    accounts: () => accountEntries(values.accounts),
    files: () => fileEntries(values.files),
    units: () => keyed(values.units, (unit) => unit.unit),
    containers: () => keyed(values.containers, byName),
    stores: () => keyed(values.stores, byPath),
    overlays_unguarded: () => keyed(values.overlays_unguarded, itself),
    snaps: () => values.snaps.map((snap) => [snap.name, { value: snap, outsideStore: snap.revision.startsWith("x") }]),
    docker_group: () => keyed(values.docker_group, itself),
    docker_socket: () => [single("docker_socket", values.docker_socket)],
    special: () => keyed(values.special, byPath),
    epochs: () => keyed(manifest.epochs, (entry: ManifestEpoch) => `${entry.scope}/${entry.tier}`),
  };
  return new Map(pairs[group]());
}

function groupDiff(group: DiffGroup, before: Entries, after: Entries): GroupDiff {
  const added: DiffEntry[] = [];
  const changed: DiffChange[] = [];
  for (const [key, entry] of after) {
    const old = before.get(key);
    if (old === undefined) added.push({ key, ...entry });
    else if (!same(old.value, entry.value)) changed.push({ key, before: old.value, after: entry.value, outsideStore: entry.outsideStore });
  }
  const removed = [...before].filter(([key]) => !after.has(key)).map(([key, entry]): DiffEntry => ({ key, value: entry.value, outsideStore: false }));
  return { group, added, removed, changed };
}

/**
 * Per group of `values` and for `epochs`, the entries added, removed and changed against `old` (null: the first
 * manifest, every entry added). Only groups with a change are answered, in the order of the schema, and no value
 * outside the entries shown (S5, S16).
 */
export function entryDiff(old: SealedManifest | null, next: SealedManifest): GroupDiff[] {
  const groups: DiffGroup[] = [...FIELDS, "epochs"];
  return groups
    .map((group) => groupDiff(group, old === null ? new Map<string, Entry>() : entriesOf(group, old), entriesOf(group, next)))
    .filter((diff) => diff.added.length > 0 || diff.removed.length > 0 || diff.changed.length > 0);
}

export type EpochAnswer = "equal" | "behind" | "ahead" | "fork";
export interface PinnedHash {
  epoch: number;
  sha256: string;
}
/** A holder's own pin history of one scope per tier, every epoch it pinned with the SHA-256 of its signed bytes. */
export interface ManifestPins {
  strict: readonly PinnedHash[];
  standard: readonly PinnedHash[];
}

function tierAnswer(named: ManifestEpoch | undefined, history: readonly PinnedHash[]): EpochAnswer | null {
  const pin = history.reduce<PinnedHash | undefined>((top, entry) => (top === undefined || entry.epoch > top.epoch ? entry : top), undefined);
  if (named === undefined) return pin === undefined ? null : "behind";
  if (pin === undefined || named.epoch > pin.epoch) return "ahead";
  const own = history.find((entry) => entry.epoch === named.epoch);
  if (own?.sha256 !== named.sha256) return "fork";
  return named.epoch === pin.epoch ? "equal" : "behind";
}

/**
 * Per tier of `scope`, the manifest's epoch against the holder's own history: `equal` at the pin, `behind` below it with
 * the own hash or not named while pinned, `ahead` beyond it or with nothing pinned, `fork` for an epoch of the own
 * history with another hash or one at or below the pin that the history lacks; null where neither names the tier.
 */
export function manifestEpochs(manifest: SealedManifest, scope: string, pins: ManifestPins): { strict: EpochAnswer | null; standard: EpochAnswer | null } {
  const named = (tier: ManifestEpoch["tier"]): ManifestEpoch | undefined => manifest.epochs.find((entry) => entry.scope === scope && entry.tier === tier);
  return { strict: tierAnswer(named("strict"), pins.strict), standard: tierAnswer(named("standard"), pins.standard) };
}

/** The last accepted manifest by `seq` and the SHA-256 of its signed bytes. */
export interface ManifestMark {
  seq: number;
  sha256: string;
}

/**
 * A manifest above the last `seq`, or the same bytes again (`repeat`, nothing to write); a lower `seq`, or the same `seq`
 * with other bytes, is `sealed-manifest-seq`. Null: nothing accepted yet.
 */
export function manifestSeq(last: ManifestMark | null, next: ManifestMark): { ok: true; repeat: boolean } | Failure<"sealed-manifest-seq"> {
  if (last === null || next.seq > last.seq) return { ok: true, repeat: false };
  if (next.seq === last.seq && next.sha256 === last.sha256) return { ok: true, repeat: true };
  return { ok: false, code: "sealed-manifest-seq" };
}

export interface ManifestContext {
  /** Absolute path of `ssh-keygen` (`resolveSshKeygen`). */
  keygen: string;
  instance: string;
  now: Date;
  /** `verifySshSignature` in production; a counted double in tests. */
  verify: typeof verifySshSignature;
}

export type ManifestScopeCode =
  | "sealed-statement-not-canonical"
  | "sealed-statement-invalid"
  | "sealed-wrong-instance"
  | "sealed-statement-future"
  | "sealed-manifest-scope-signature"
  | "sealed-chain-fork"
  | SshSignatureCode;

export interface VerifiedManifestScope {
  manifest: SealedManifest;
  /** The SHA-256 of the signed bytes, the mark of the `seq` rule. */
  sha256: string;
  signer: { fingerprint: SshFingerprint; role: SignerRole };
}

function blobHex(key: SshPublicKey): string {
  return sshKeyBlob(key).toString("hex");
}

/**
 * The signers of `named` that count: still named by the newest pinned strict epoch (S19, a signer removed since is
 * revoked), and no key that is also a holder's `signing_key` or `auth_key` (keys compared by their blob).
 */
function countingSigners(named: StrictRecipientSet, newestSigners: readonly SealedSigner[], holderKeys: readonly SshPublicKey[]): SealedSigner[] {
  const newest = new Set(newestSigners.map((signer) => blobHex(signer.key)));
  const holders = new Set([...holderKeys, ...named.recipients.flatMap((recipient) => ("signing_key" in recipient ? [recipient.signing_key] : []))].map(blobHex));
  return named.signers.filter((signer) => newest.has(blobHex(signer.key)) && !holders.has(blobHex(signer.key)));
}

/**
 * One scope's signature over the manifest (Q14). Before `ctx.verify` spawns: the bound in UTF-8 bytes, the canonical
 * bytes, `instance`, `at` not in the future, an entry `strict` of the scope at the epoch of `named` (else
 * `sealed-manifest-scope-signature`) whose hash is the pinned one (S3, else `sealed-chain-fork`). Then the signature
 * against the signers of `named` that `newestSigners`, the newest pinned strict epoch's, still name (S4, S19), less every
 * key that is also a holder's: the `signing_key` of a recipient of `named` and each of `holderKeys` (the `auth_key` of
 * every holder and the `signing_key` of holders of other chains the caller knows). `named` of another instance throws.
 */
export async function verifyManifestScope(
  ctx: ManifestContext,
  named: PinnedEpoch<StrictRecipientSet>,
  newestSigners: readonly SealedSigner[],
  holderKeys: readonly SshPublicKey[],
  statement: Uint8Array,
  signature: string,
): Promise<({ ok: true } & VerifiedManifestScope) | Failure<ManifestScopeCode> | SignatureTimeout> {
  const strict = named.set;
  if (strict.instance !== ctx.instance) throw new Error("sealed: strict chain of another instance passed to verifyManifestScope");
  if (statement.byteLength > MAX_MANIFEST_BYTES) return { ok: false, code: "sealed-statement-invalid" };
  const parsed = parseSignedStatement(NAMESPACE, statement);
  if (!parsed.ok) return parsed;
  const manifest = parsed.statement;
  if (manifest.instance !== ctx.instance) return { ok: false, code: "sealed-wrong-instance" };
  const future = notInFuture(manifest.at, ctx.now);
  if (!future.ok) return future;
  const entry = manifest.epochs.find((candidate) => candidate.scope === strict.scope && candidate.tier === "strict");
  if (entry?.epoch !== strict.epoch) return { ok: false, code: "sealed-manifest-scope-signature" };
  if (entry.sha256 !== named.sha256) return { ok: false, code: "sealed-chain-fork" };
  const signers = countingSigners(strict, newestSigners, holderKeys);
  const verified = await ctx.verify({ keygen: ctx.keygen, namespace: NAMESPACE, message: statement, signature, signers: signers.map((signer) => signer.key) });
  if (!verified.ok) return verified;
  const signer = signers.find((candidate) => candidate.key === verified.key);
  if (signer === undefined) throw new Error("sealed: verified key is not among the signers it was checked against");
  return { ok: true, manifest, sha256: createHash("sha256").update(statement).digest("hex"), signer: { fingerprint: verified.fingerprint, role: signer.role } };
}
