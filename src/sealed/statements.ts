import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { SealedKind } from "../config/sealed.js";
import { EntityRef } from "../contracts/kinds.js";
import { Instant } from "../domain/schemas.js";
import { decodeAgeRecipient } from "./age-recipient.js";

/**
 * The signed statements of the sealed store (docs/architecture.md §16.5). Every schema is `.strict()`: a key the
 * contract does not name makes the statement invalid, because a signer signed bytes, not a subset of them.
 */

export { SealedKind };
export const Sid = z.string().regex(/^s\d{4,}$/);
export const N = z.number().int().min(1);
export const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
export const OpId = z.string().regex(/^op-[a-z0-9]{12}$/);
export const CandidateId = z.string().regex(/^[a-z][a-z0-9-]{1,39}-c\d{4,}$/);
export const HolderId = z.string().regex(/^h-[a-z0-9]{8}$/);
export type HolderId = z.infer<typeof HolderId>;
const SSH_KEY_LINE = /^(ssh-ed25519|ecdsa-sha2-nistp256) ([A-Za-z0-9+/]+={0,2})$/;

/** The key blob of an OpenSSH line; keys are compared by it, never by their text. */
export function sshKeyBlob(line: string): Buffer {
  return Buffer.from(line.slice(line.indexOf(" ") + 1), "base64");
}

/** The SSH wire fields of each key type: a string field is its text, a number is the exact length of an opaque field. */
const KEY_FIELDS: Record<string, readonly (string | number)[]> = {
  "ssh-ed25519": ["ssh-ed25519", 32],
  "ecdsa-sha2-nistp256": ["ecdsa-sha2-nistp256", "nistp256", 65],
};

/** Every field at its exact length and no byte after the last one: a blob with trailing bytes is a second spelling. */
function blobMatches(blob: Buffer, fields: readonly (string | number)[]): boolean {
  let at = 0;
  for (const field of fields) {
    if (at + 4 > blob.length) return false;
    const length = blob.readUInt32BE(at);
    const value = blob.subarray(at + 4, at + 4 + length);
    at += 4 + length;
    if (at > blob.length) return false;
    if (typeof field === "number" ? length !== field : value.toString("latin1") !== field) return false;
  }
  return at === blob.length;
}

/**
 * Only canonical base64 (re-encoding the blob gives the input back, so `K`, `K=` and `K==` are not three spellings of one
 * key) whose blob is exactly one key of the type the line names.
 */
function canonicalKeyLine(line: string): boolean {
  const match = SSH_KEY_LINE.exec(line);
  const [, type, base64] = match ?? [];
  const fields = type === undefined ? undefined : KEY_FIELDS[type];
  if (fields === undefined || base64 === undefined) return false;
  const blob = Buffer.from(base64, "base64");
  return blob.toString("base64") === base64 && blobMatches(blob, fields);
}

/** One OpenSSH public key line without a comment; only the two key types Secretive and `ssh-keygen -t ed25519` make. */
export const SshPublicKey = z.string().regex(SSH_KEY_LINE).refine(canonicalKeyLine, { message: "sealed-key-not-canonical" });
export type SshPublicKey = z.infer<typeof SshPublicKey>;
/** As `ssh-keygen -lf` prints it: `SHA256:` and the unpadded base64 of the key blob's SHA-256. */
export const SshFingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/);
export type SshFingerprint = z.infer<typeof SshFingerprint>;

const Signed = { v: z.literal(1), instance: ScopeName, scope: ScopeName };

export const Subject = z.discriminatedUnion("type", [
  z.object({ type: z.literal("entity"), ref: EntityRef }).strict(),
  z.object({
    type: z.literal("external"),
    system: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
    key: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
  }).strict(),
  z.object({ type: z.literal("unresolved") }).strict(),
]);

/**
 * `age1…` (X25519, 32 bytes) or `age1tag1…` (compressed P-256 point, 33 bytes) in bech32 lower case only, checksum, length
 * and point decoded (D422), so one recipient has one spelling and the structural blob check can compute its tag.
 */
export const AgeRecipient = z.string().regex(/^age1(?:tag1)?[qpzry9x8gf2tvdw0s3jn54khce6mua7l]+$/).superRefine((recipient, ctx) => {
  const decoded = decodeAgeRecipient(recipient);
  if (!decoded.ok) ctx.addIssue({ code: "custom", message: decoded.code });
});
/** The full SHA-256 of the recipient string (D420): a person compares it, so no truncation an attacker could grind against. */
const HolderKey = { holder: HolderId, recipient: AgeRecipient, fingerprint: Sha256 };
export const Recipient = z.discriminatedUnion("kind", [
  z.object({ ...HolderKey, kind: z.literal("always-on"), signing_key: SshPublicKey }).strict(),
  z.object({ ...HolderKey, kind: z.literal("interactive"), signing_key: SshPublicKey }).strict(),
  z.object({ ...HolderKey, kind: z.literal("recovery") }).strict(),
]);
export type Recipient = z.infer<typeof Recipient>;

/** Q15 decided (D420): an online signer is reachable through the signer tool, the recovery signer only offline. */
export const SealedSigner = z.object({ key: SshPublicKey, role: z.enum(["online", "recovery"]) }).strict();
export type SealedSigner = z.infer<typeof SealedSigner>;
export type SignerRole = SealedSigner["role"];

/**
 * A rebase (D423): the epoch builds on `base` of its chain and voids `base+1 … epoch−1`, whose set hashes `voided` lists in
 * that order. The voided rows stay stored; nobody pins, confirms or seals to them. `base` 0 is checked as epoch 1.
 */
export const Supersedes = z.object({ base: z.number().int().min(0), base_sha256: Sha256.nullable(), voided: z.array(Sha256).min(1) }).strict();
export type Supersedes = z.infer<typeof Supersedes>;

const ChainHead = { ...Signed, epoch: z.number().int().min(1), recipients: z.array(Recipient).min(2), created_at: Instant, supersedes: Supersedes.optional() };

export const StrictRecipientSet = z.object({
  ...ChainHead,
  tier: z.literal("strict"),
  signers: z.array(SealedSigner).min(2),
  kind_floors: z.partialRecord(SealedKind, z.literal("strict")),
}).strict();
export type StrictRecipientSet = z.infer<typeof StrictRecipientSet>;

/** `strict_epoch`: the strict epoch whose signers this epoch is checked against (D420). */
export const StandardRecipientSet = z.object({
  ...ChainHead,
  tier: z.literal("standard"),
  strict_epoch: z.number().int().min(1),
}).strict();
export type StandardRecipientSet = z.infer<typeof StandardRecipientSet>;

type RecipientSetShape = StrictRecipientSet | StandardRecipientSet;

function countOf(set: RecipientSetShape, kind: Recipient["kind"]): number {
  return set.recipients.filter((recipient) => recipient.kind === kind).length;
}

function duplicated(values: readonly string[]): boolean {
  return new Set(values).size !== values.length;
}

/**
 * Holders and recipients unique, signer keys by their blob; strict: no always-on, at least one online and one recovery signer, signers unique;
 * standard: exactly one always-on (Q9); both: at least one interactive and one recovery recipient; a rebase lists exactly
 * `epoch − base − 1` voided hashes and has `base_sha256` null exactly when `base` is 0 (D423).
 */
export function chainShape(set: RecipientSetShape, ctx: z.core.$RefinementCtx): void {
  const issue = (message: string): void => {
    ctx.addIssue({ code: "custom", message });
  };
  if (duplicated(set.recipients.map((recipient) => recipient.holder))) issue("sealed-chain-holder-twice");
  if (duplicated(set.recipients.map((recipient) => recipient.recipient))) issue("sealed-chain-recipient-twice");
  if (countOf(set, "interactive") < 1) issue("sealed-chain-without-interactive");
  if (countOf(set, "recovery") < 1) issue("sealed-chain-without-recovery");
  const supersedes = set.supersedes;
  if (supersedes !== undefined) {
    if (supersedes.voided.length !== set.epoch - supersedes.base - 1) issue("sealed-supersedes-count");
    if ((supersedes.base === 0) !== (supersedes.base_sha256 === null)) issue("sealed-supersedes-base");
  }
  if (set.tier === "standard") {
    if (countOf(set, "always-on") !== 1) issue("sealed-chain-always-on-count");
    return;
  }
  if (countOf(set, "always-on") !== 0) issue("sealed-chain-always-on-in-strict");
  if (duplicated(set.signers.map((signer) => sshKeyBlob(signer.key).toString("hex")))) issue("sealed-chain-signer-twice");
  if (!set.signers.some((signer) => signer.role === "online")) issue("sealed-chain-without-online-signer");
  if (!set.signers.some((signer) => signer.role === "recovery")) issue("sealed-chain-without-recovery-signer");
}

/** One chain per (scope, tier); namespace `groundnote-sealed-set`. */
export const RecipientSet = z.discriminatedUnion("tier", [StrictRecipientSet, StandardRecipientSet]).superRefine(chainShape);
export type RecipientSet = z.infer<typeof RecipientSet>;

function labelOnlyForEntity(confirm: { subject: z.infer<typeof Subject>; subject_label?: string | undefined }, ctx: z.core.$RefinementCtx): void {
  const entity = confirm.subject.type === "entity";
  if (entity === (confirm.subject_label !== undefined)) return;
  ctx.addIssue({ code: "custom", message: entity ? "sealed-label-missing" : "sealed-label-without-entity" });
}

export const SealedConfirm = z.object({
  ...Signed,
  sid: Sid,
  n: N,
  blob_sha256: Sha256,
  subject: Subject,
  subject_label: z.string().min(1).max(200).optional(),
  at: Instant,
}).strict().superRefine(labelOnlyForEntity);

export const SealedAttest = z.object({
  ...Signed,
  sid: Sid,
  n: N,
  blob_sha256: Sha256,
  holder: HolderId,
  verify_kind: z.enum(["structural", "full"]),
  ok: z.boolean(),
  at: Instant,
}).strict();

export const SealedSeal = z.object({
  ...Signed,
  candidate: CandidateId,
  kind: SealedKind,
  subject: Subject,
  target: z.enum(["document", "span"]),
  at: Instant,
}).strict();

export const SealedDismiss = z.object({ ...Signed, candidate: CandidateId, sid: Sid, at: Instant }).strict();

export const SealedRevoke = z.object({
  ...Signed,
  action: z.enum(["revoke-op", "lock", "unlock", "delete"]),
  target: z.union([OpId, Sid]),
  at: Instant,
}).strict();

/** Instance-wide: no `scope`, one entry per scope whose strict chain lists the signer (16.9, Q8). */
export const SealedRevocationHead = z.object({
  v: z.literal(1),
  instance: ScopeName,
  signer: SshFingerprint,
  seq: z.number().int().min(1),
  at: Instant,
  scopes: z.array(z.object({ scope: ScopeName, digest: Sha256 }).strict()).min(1),
}).strict();

/**
 * The interactive holder's confirmation that a person compared old and new fingerprints in its window (D420): signed
 * with its `signing_key` from the epoch the confirmed one builds on (its `base` for a rebase), at strict epoch 1 from that
 * epoch itself (D423), over the SHA-256 of the canonical set bytes.
 */
export const SealedPinConfirm = z.object({
  ...Signed,
  tier: z.enum(["standard", "strict"]),
  epoch: z.number().int().min(1),
  set_sha256: Sha256,
  holder: HolderId,
  at: Instant,
}).strict();

/** Namespace → schema; `ssh-keygen -Y verify -n` binds a signature to exactly one of them. */
export const SEALED_STATEMENTS = {
  "groundnote-sealed-set": RecipientSet,
  "groundnote-sealed-confirm": SealedConfirm,
  "groundnote-sealed-attest": SealedAttest,
  "groundnote-sealed-seal": SealedSeal,
  "groundnote-sealed-dismiss": SealedDismiss,
  "groundnote-sealed-revoke": SealedRevoke,
  "groundnote-sealed-revocation-head": SealedRevocationHead,
  "groundnote-sealed-pin": SealedPinConfirm,
} as const;
export type SealedNamespace = keyof typeof SEALED_STATEMENTS;
export type SealedStatementOf<N extends SealedNamespace> = z.infer<(typeof SEALED_STATEMENTS)[N]>;
