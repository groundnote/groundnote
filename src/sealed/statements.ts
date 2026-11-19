import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { PurposeCode, SealedKind } from "../config/sealed.js";
import { EntityRef } from "../contracts/kinds.js";
import { Day, Instant } from "../domain/schemas.js";
import { isInvisible } from "../security/untrusted.js";
import { decodeAgeRecipient } from "./age-recipient.js";
import { SEALED_REF } from "./ref.js";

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
/** Branded, for a function that takes a scope and a sid side by side (`revocationState`), so the two cannot be swapped (S7). */
export const SealedScopeName = ScopeName.brand<"SealedScopeName">();
export type SealedScopeName = z.infer<typeof SealedScopeName>;
export const SealedSid = Sid.brand<"SealedSid">();
export type SealedSid = z.infer<typeof SealedSid>;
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

/** The system and the key of an external subject, unanchored, so the stored form `<system>:<key>` is built from them too. */
export const EXTERNAL_SYSTEM = "[a-z][a-z0-9-]{1,39}";
export const EXTERNAL_KEY = "[A-Za-z0-9._:-]{1,128}";

export const Subject = z.discriminatedUnion("type", [
  z.object({ type: z.literal("entity"), ref: EntityRef }).strict(),
  z.object({
    type: z.literal("external"),
    system: z.string().regex(new RegExp(`^${EXTERNAL_SYSTEM}$`)),
    key: z.string().regex(new RegExp(`^${EXTERNAL_KEY}$`)),
  }).strict(),
  z.object({ type: z.literal("unresolved") }).strict(),
]);
export type Subject = z.infer<typeof Subject>;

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

/**
 * By a signer of the strict epoch `strict_epoch` names (16.14 4e-1b): the days of version `n` as the person gave them to
 * `sealed create`, bound to the blob it encrypted, so the host's plaintext columns cannot change unseen. At least one day.
 */
export const SealedDates = z.object({
  ...Signed,
  sid: Sid,
  n: N,
  blob_sha256: Sha256,
  strict_epoch: z.number().int().min(1),
  valid_until: Day.nullable(),
  document_date: Day.nullable(),
  at: Instant,
}).strict().refine((dates) => dates.valid_until !== null || dates.document_date !== null, { message: "sealed-dates-empty" });
export type SealedDates = z.infer<typeof SealedDates>;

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

/** 128 random bits of a holder's `state.json` (4d-2, U1): a new one makes every receipt of the old state count for nothing. */
export const StateId = z.string().regex(/^[0-9a-f]{32}$/);
/**
 * The head of a holder's journal (16.18 4i-4, d8): its length in lines, the SHA-256 of its last line and that line's
 * `prev`, 64 zeros each for an empty journal, with the `state_id` it belongs to. The outcome, the hello and the poll carry
 * it, so the host sees a journal that stepped back (S1/R1, S7, R9, R11).
 */
export const JournalHead = z
  .object({ state_id: StateId, journal_lines: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), journal_sha256: Sha256, journal_prev: Sha256 })
  .strict();
export type JournalHead = z.infer<typeof JournalHead>;
/** The signer tool's probe nonce: 32 random bytes as 64 lower-case hex characters, the form of the enrollment nonce (D425). */
export const Nonce = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * By a holder with its `signing_key` (D427): the receipt of exactly one revocation, `revoke_sha256` over its signed bytes,
 * for the holder's current `state_id`, so a receipt of an earlier state clears no warning.
 */
export const SealedRevokeReceipt = z.object({ ...Signed, holder: HolderId, revoke_sha256: Sha256, state_id: StateId, at: Instant }).strict();

export const SealedRef = z.string().regex(SEALED_REF);
/** A ref with its version: what a holder decided on is always one version. */
export const SealedVersionRef = SealedRef.regex(/@[1-9]\d*$/);

/**
 * A statement's signed text or its armored SSH signature as the host takes and answers it: a `SealedDates` is a few
 * hundred bytes and an SSH signature under 1 KiB (16.14 4e-1b, 4e-4).
 */
export const SignedText = z.string().min(1).max(4096);
/** `<kind>:<seq>` of ops `grant` (person or service). */
export const GrantId = z.string().regex(/^(?:person|service):[1-9]\d{0,8}$/);
export const Sink = z.union([z.literal("display"), z.literal("caller"), z.literal("restore"), z.string().regex(/^endpoint:[a-z][a-z0-9-]{1,39}$/)]);
/** Made by the host per release request (`sealed_release.id`); proposed in the form of `OpId`. */
export const ReleaseId = z.string().regex(/^rel-[a-z0-9]{12}$/);
/** Made by the holder that starts a re-seal run (`sealed_reseal_run.id`); proposed in the form of `OpId`. */
export const ResealRunId = z.string().regex(/^rs-[a-z0-9]{12}$/);
const Label = z.string().min(1).max(200);

interface RefLabels {
  subject: Subject;
  subject_label?: string | undefined;
  sealed_label?: string | undefined;
  named?: unknown;
}

/** `labelOnlyForEntity`, and `sealed_label` and `named` stand only beside `subject_label` (16.8). */
function refLabels(ref: RefLabels, ctx: z.core.$RefinementCtx): void {
  labelOnlyForEntity(ref, ctx);
  if (ref.subject_label !== undefined) return;
  if (ref.sealed_label !== undefined || ref.named !== undefined) ctx.addIssue({ code: "custom", message: "sealed-label-detail-without-label" });
}

export const SealedOperationRef = z.object({
  ref: SealedRef,
  kind: SealedKind,
  subject: Subject,
  subject_label: Label.optional(),
  sealed_label: Label.optional(),
  named: z.object({ by: z.string().max(80), at: Instant }).strict().optional(),
}).strict().superRefine(refLabels);

/** Every ref in `scope` and the lifetime are checked by `verifyOperation` and `operationLifetime` (`src/sealed/operation.ts`). */
export const SealedOperation = z.object({
  ...Signed,
  op: OpId,
  purpose: z.object({ code: PurposeCode, note: z.string().max(200) }).strict(),
  refs: z.array(SealedOperationRef).min(1).max(50),
  requesters: z.array(GrantId).min(1).max(5),
  // At most 10: the three fixed sinks and a few endpoints; every sink is shown to the person who signs, and the bound caps the signed bytes.
  sinks: z.array(Sink).min(1).max(10),
  max_releases: z.number().int().min(1).max(50),
  not_after: Instant,
  created_at: Instant,
}).strict();
export type SealedOperation = z.infer<typeof SealedOperation>;

/** The reasons of `release-denied` (§16.10): a closed list, so an outcome can never carry a value. */
export const ReleaseReason = z.enum(["cap", "stopped", "pre-check", "user-denied", "envelope-mismatch", "label-mismatch", "blob-mismatch", "unconfirmed", "replay", "operation"]);

/** A reason exactly for a denial: a release has none. */
function reasonOnlyForDenial(outcome: { outcome: "released" | "denied"; reason: string | null }, ctx: z.core.$RefinementCtx): void {
  if ((outcome.outcome === "denied") === (outcome.reason !== null)) return;
  ctx.addIssue({ code: "custom", message: "sealed-outcome-reason" });
}

/** Proposal §5.6 step 5, by the deciding holder; `expired` is the host's and never signed. A `caller` value travels beside it (T4). */
export const SealedReleaseOutcome = z.object({
  ...Signed,
  holder: HolderId,
  release_id: ReleaseId,
  op: OpId,
  ref: SealedVersionRef,
  blob_sha256: Sha256,
  outcome: z.enum(["released", "denied"]),
  reason: ReleaseReason.nullable(),
  sink: Sink,
  decided_at: Instant,
  ...JournalHead.shape,
}).strict().superRefine(reasonOnlyForDenial);

export const SealedDelivery = z.object({ ...Signed, holder: HolderId, release_id: ReleaseId, op: OpId, sink: Sink, delivered_at: Instant }).strict();

/**
 * A re-seal run after a newly pinned epoch (P20): start, one map per blob (old → new hash, Q13), end with the count. The
 * start names the epoch with `set_sha256` like `SealedPinConfirm`, so a run binds to the set its holder pinned, never to
 * another set under the same epoch number (a fork, D423).
 */
export const SealedResealStart = z.object({
  ...Signed,
  holder: HolderId,
  run: ResealRunId,
  tier: z.enum(["standard", "strict"]),
  epoch: z.number().int().min(1),
  set_sha256: Sha256,
  started_at: Instant,
}).strict();

export const SealedResealMap = z.object({ ...Signed, holder: HolderId, run: ResealRunId, sid: Sid, n: N, old_sha256: Sha256, new_sha256: Sha256, at: Instant }).strict();

export const SealedResealEnd = z.object({ ...Signed, holder: HolderId, run: ResealRunId, count: z.number().int().min(0), ended_at: Instant }).strict();

/** The holder's answer to the signer tool's probe (4h): its current `state_id`, bound to the tool's fresh nonce. */
export const SealedHolderState = z.object({ ...Signed, holder: HolderId, state_id: StateId, nonce: Nonce, at: Instant }).strict();

/** Strictly ascending: one revocation once, and one list of revocations has one signed spelling. */
function sortedOnce(list: { revoke_sha256: readonly string[] }, ctx: z.core.$RefinementCtx): void {
  if (list.revoke_sha256.every((hash, i) => i === 0 || (list.revoke_sha256[i - 1] ?? "") < hash)) return;
  ctx.addIssue({ code: "custom", message: "sealed-list-not-sorted" });
}

/**
 * By a signer of the scope's strict chain, once per fresh holder state (U1): every revocation of the scope its tool holds.
 * No revocation head: it carries no freshness rule (D427).
 */
export const SealedRevocationList = z.object({
  ...Signed,
  holder: HolderId,
  state_id: StateId,
  // At most 10 000 (about 670 KB of hashes): lock, unlock and delete per sid and revoke-op per operation over a scope's
  // life, deletions kept forever; the bound caps what one parse takes, and a scope reaching it needs a new contract decision.
  revoke_sha256: z.array(Sha256).max(10_000),
  at: Instant,
}).strict().superRefine(sortedOnce);

/*
 * The integrity manifest (16.16, 4f-1a): the reporter's values, its report and the instance-wide signed statement. They
 * stand here, not in `manifest.ts`, because `SEALED_STATEMENTS` below needs `SealedManifest` while the manifest's
 * functions need `parseSignedStatement`, which reads `SEALED_STATEMENTS`: a schema in `manifest.ts` would be an import cycle.
 * No field takes a secret: keys only as fingerprints, files only as hashes, start arguments, environment values and
 * volume options only inside one hash of the reporter: SHA-256 for arguments and environment, HMAC-SHA-256 with the
 * reporter's key for the volume options (S7, S18, S20, S24; the key and its use in 4f-1b).
 */

type SortKey = readonly string[];

/** Negative, zero or positive as `a` sorts before, with or after `b` by Unicode code point, as jq sorts. */
function byCodePoint(a: string, b: string): number {
  const left = Array.from(a);
  const right = Array.from(b);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const difference = (left[i]?.codePointAt(0) ?? 0) - (right[i]?.codePointAt(0) ?? 0);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
}

function precedes(a: SortKey, b: SortKey): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const order = byCodePoint(a[i] ?? "", b[i] ?? "");
    if (order !== 0) return order < 0;
  }
  return false;
}

/**
 * Strictly ascending by `key`, compared by code point, not by UTF-16 unit (a path beyond the BMP sorts after one of
 * U+E000–U+FFFF): sorted, and no entry twice, so one list has one spelling.
 */
function sortedBy<T>(key: (item: T) => SortKey) {
  return (list: readonly T[], ctx: z.core.$RefinementCtx): void => {
    if (list.every((item, i) => i === 0 || precedes(key(list[i - 1] as T), key(item)))) return;
    ctx.addIssue({ code: "custom", message: "sealed-list-not-sorted" });
  };
}

/**
 * No control or invisible character in a value a person reads before Touch ID (S2): C0 with tab and line feed, DEL,
 * C1, bidi controls, U+2028 and U+2029, every other default-ignorable code point and a lone surrogate (`\p{Cs}`, no
 * character at all). A host name with one fails the schema, which fails closed.
 */
function printable(text: string): boolean {
  for (const char of text) {
    const point = char.codePointAt(0) ?? 0;
    if (point === 0x09 || point === 0x0a || (point >= 0xd800 && point <= 0xdfff) || isInvisible(point)) return false;
  }
  return true;
}

const Text = (max: number) => z.string().max(max).refine(printable, { message: "sealed-manifest-invisible" });

const AbsPath = z.string().regex(/^\/[^\0\n]{0,4095}$/).refine(printable, { message: "sealed-manifest-invisible" });
export const Account = z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/);
const Mode = z.string().regex(/^[0-7]{4}$/);
const FileHash = z.object({ path: AbsPath, sha256: Sha256 }).strict();
const Files = z.array(FileHash).max(512).superRefine(sortedBy((file: z.infer<typeof FileHash>) => [file.path]));
/** A symlink in sshd_config.d also stands with the hash of the file it leads to (S3 of the review of the Match blocks). */
const SshdFile = FileHash.extend({ content_sha256: Sha256.optional() }).strict();
const SshdFiles = z.array(SshdFile).max(512).superRefine(sortedBy((file: z.infer<typeof SshdFile>) => [file.path]));
/** S17: owned by root or a root-equal group, or with capabilities (b4). */
const SpecialFile = z.object({ path: AbsPath, mode: Mode, owner: Account, group: Account, sha256: Sha256, caps: Text(256).nullable() }).strict();
/** `type` and `device` for the driver `local` only, else null; every other option only inside `options_sha256` (S20). */
const Volume = z.object({
  name: Text(255),
  driver: Text(128),
  type: Text(64).nullable(),
  device: Text(1024).nullable(),
  options_sha256: Sha256.nullable(),
}).strict();
const Mount = z.object({ source: AbsPath, target: AbsPath, read_only: z.boolean(), volume: Volume.nullable() }).strict();
const Device = z.object({ host: AbsPath, container: AbsPath, permissions: z.string().regex(/^[rwm]{1,3}$/) }).strict();
const Port = z.object({ container: z.string().regex(/^\d{1,5}\/(tcp|udp)$/), host_ip: Text(45), host_port: z.string().regex(/^\d{1,5}$/) }).strict();
export const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
/** A name of at most 255 characters before `@`; a registry port only right after the first component (`host:5000/name`). */
const RepoDigest = z.string().regex(/^(?=[^@]{1,255}@)[a-z0-9][a-z0-9._-]*(?::[0-9]{1,5}(?=\/))?[a-z0-9./_-]*@sha256:[0-9a-f]{64}$/);
/**
 * Why the reporter did not read a file an account controls (security review condition, decided by the orchestrator,
 * 2026-11-15): not a regular file, a symlink along a level of another account, into /proc, /sys or /dev or to a file of
 * another account, over 1 MiB or 64 keys, past its time, not openable, or a line ssh-keygen gives no single fingerprint
 * for (`unparsed`, security review blocker B3, verified, decided by the orchestrator, 2026-11-15). A refused file is a value of its own, never one without keys, since sshd may still
 * read a key the reporter did not; signing refuses a draft with one (4f-1d).
 */
export const FileRefusal = z.enum(["not-regular", "unsafe-path", "too-large", "timeout", "unreadable", "unparsed"]);
/**
 * An account's key file. Owner and mode are null only with `unreadable`, a file the account could not stat, open or
 * read (EACCES, EPERM or another error, or a time out before the stat), or with `unsafe-path` from a magic link or
 * symlink loop on a level before the stat (security review, decided by the orchestrator, 2026-11-15), never a guess.
 */
const KeyFile = z.object({ path: AbsPath, owner: Account.nullable(), mode: Mode.nullable(), keys: z.array(SshFingerprint).max(64), refused: FileRefusal.optional() })
  .strict()
  .refine((file) => file.refused === undefined || file.keys.length === 0, { message: "sealed-manifest-refused-with-keys" })
  .refine((file) => (file.owner === null) === (file.mode === null) && (file.owner !== null || file.refused === "unreadable" || file.refused === "unsafe-path"), { message: "sealed-manifest-unknown-owner" });
/** An account's principals file: its hash, or null with the reason the reporter refused it. */
const PrincipalsFile = z.object({ path: AbsPath, sha256: Sha256.nullable(), refused: FileRefusal.optional() })
  .strict()
  .refine((file) => (file.sha256 === null) === (file.refused !== undefined), { message: "sealed-manifest-refused-with-hash" });
const PrincipalsFiles = z.array(PrincipalsFile).max(512).superRefine(sortedBy((file: z.infer<typeof PrincipalsFile>) => [file.path]));
/** What `systemctl show` names: `FragmentPath`, `DropInPaths`, `EnvironmentFiles` (S2). */
const Unit = z.object({ unit: Text(256), fragment: FileHash.nullable(), drop_ins: Files, environment_files: Files }).strict();
const RootGroup = z.enum(["sudo", "wheel", "admin", "disk", "lxd", "incus", "kmem", "shadow"]);
const ModeName = Text(64);
const CapList = z.array(Text(64)).max(64);
const SecurityOpt = z.array(Text(256)).max(32);

const Start = z.object({
  path: AbsPath,
  args_sha256: Sha256,
  user: Text(64),
  privileged: z.boolean(),
  read_only: z.boolean(),
  network_mode: ModeName,
  pid_mode: ModeName,
  ipc_mode: ModeName,
  userns_mode: ModeName,
  cap_add: CapList,
  cap_drop: CapList,
  security_opt: SecurityOpt,
  devices: z.array(Device).max(64),
  sysctls: z.array(z.object({ name: Text(128), value: Text(256) }).strict()).max(64),
  ports: z.array(Port).max(64),
  mounts: z.array(Mount).max(64),
  env_names: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)).max(256),
  env_sha256: Sha256,
}).strict();

const LoginAccount = z.object({
  account: Account,
  uid: z.number().int().min(0),
  gid: z.number().int().min(0),
  /**
   * Information only: an account without a login shell (nologin, false) is listed too once it has key or principals
   * files; an empty shell is /bin/sh (passwd(5)), a login shell (R40).
   */
  shell: AbsPath.or(z.literal("")),
  key_files: z.array(KeyFile).max(8),
  principals: PrincipalsFiles,
  /**
   * As `sshd -T -C user=<account>` gives them, so a `Match User` or `Group` block counts (as built, Match blocks); null
   * where it equals the global value in `accounts.sshd`, which the report never repeats (R3/S3). An account whose value
   * differs from the global one is listed whatever its shell, and so is every account sshd may let in without a file
   * of its own (a keys or principals command, or a CA without a principals file, S4). A Match block on a connection's
   * criterion that sets one of the seven sshd values stops the reporter instead (exit 9).
   */
  authorizedkeyscommand: Text(1024).nullable(),
  authorizedkeyscommanduser: Text(1024).nullable(),
  /** Decides which principals of a certificate count, so it opens a login like `authorizedkeyscommand`. */
  authorizedprincipalscommand: Text(1024).nullable(),
  authorizedprincipalscommanduser: Text(1024).nullable(),
  trustedusercakeys: Text(1024).nullable(),
  /** The file its `trustedusercakeys` names when that is neither `none` nor the global value; else null. */
  ca_keys: KeyFile.nullable(),
}).strict();

/** The values a login account carries only where they differ from `accounts.sshd`. */
const OWN_SSHD_VALUES = ["authorizedkeyscommand", "authorizedkeyscommanduser", "authorizedprincipalscommand", "authorizedprincipalscommanduser", "trustedusercakeys"] as const;

/** One spelling per report (R3/S3): a login account's value equal to the global one stands as null, never repeated. */
function ownValuesDiffer(accounts: { sshd: Record<(typeof OWN_SSHD_VALUES)[number], string>; login: readonly Record<(typeof OWN_SSHD_VALUES)[number], string | null>[] }, ctx: z.core.$RefinementCtx): void {
  if (accounts.login.every((entry) => OWN_SSHD_VALUES.every((key) => entry[key] === null || entry[key] !== accounts.sshd[key]))) return;
  ctx.addIssue({ code: "custom", message: "sealed-manifest-login-repeats-global" });
}

/** S1, S14 (sorted, S6 of the review of 4f-1a): uid 0, the root-equal groups with primary members, the seven sshd values of `sshd -T`, every login account. */
const Accounts = z.object({
  uid0: z.array(Account).min(1).max(16).superRefine(sortedBy((account: string) => [account])),
  root_groups: z.array(z.object({ group: RootGroup, members: z.array(Account).max(64) }).strict()).max(8).superRefine(sortedBy((entry: { group: string }) => [entry.group])),
  sshd: z.object({
    authorizedkeysfile: Text(1024),
    authorizedkeyscommand: Text(1024),
    trustedusercakeys: Text(1024),
    authorizedprincipalsfile: Text(1024),
    /** The global commands and their users, pinned like the four values above: seven in all (as built, Match blocks). */
    authorizedkeyscommanduser: Text(1024),
    authorizedprincipalscommand: Text(1024),
    authorizedprincipalscommanduser: Text(1024),
  }).strict(),
  ca_keys: KeyFile.nullable(),
  login: z.array(LoginAccount).max(256).superRefine(sortedBy((entry: { account: string }) => [entry.account])),
}).strict().superRefine(ownValuesDiffer);

/** S12, S22: the part of a running container's start that opens the host. */
const Container = z.object({
  name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/),
  image_id: Digest,
  repo_digest: RepoDigest.nullable(),
  privileged: z.boolean(),
  network_mode: ModeName,
  pid_mode: ModeName,
  ipc_mode: ModeName,
  userns_mode: ModeName,
  security_opt: SecurityOpt,
  cap_add: CapList,
  devices: z.array(Device).max(64),
  ports: z.array(Port).max(64),
  mounts: z.array(Mount).max(64),
}).strict();

const Store = z.object({ path: AbsPath, owner: Account, mode: Mode }).strict();
const Snap = z.object({ name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/), revision: z.string().regex(/^x?\d{1,10}$/) }).strict();

/** Every field is the reporter's, root on the host (16.16). */
export const IntegrityValues = z.object({
  image: z.object({ repo_digest: RepoDigest, id: Digest }).strict(),
  start: Start,
  accounts: Accounts,
  files: z.object({ groundnote_json: Files, sshd: SshdFiles, pam: Files, sudoers: Files, polkit: Files, docker: Files, preload: Files, fuse: Files, cron: Files, reporter: Files }).strict(),
  units: z.array(Unit).max(64).superRefine(sortedBy((unit: { unit: string }) => [unit.unit])),
  containers: z.array(Container).max(128).superRefine(sortedBy((container: { name: string }) => [container.name])),
  stores: z.array(Store).max(4).superRefine(sortedBy((store: { path: string }) => [store.path])),
  overlays_unguarded: z.array(AbsPath).max(64).superRefine(sortedBy((path: string) => [path])),
  snaps: z.array(Snap).max(256).superRefine(sortedBy((snap: { name: string }) => [snap.name])),
  docker_group: z.array(Account).max(64).superRefine(sortedBy((account: string) => [account])),
  docker_socket: z.object({ owner: Account, group: Account, mode: Mode }).strict(),
  special: z.array(SpecialFile).max(1024).superRefine(sortedBy((file: { path: string }) => [file.path])),
}).strict();
export type IntegrityValues = z.infer<typeof IntegrityValues>;
/** A top-level key of `values`: what a comparison names, never a value (R8). */
export const IntegrityField = IntegrityValues.keyof();
export type IntegrityField = z.infer<typeof IntegrityField>;

/** `report.json` of the report directory. */
export const IntegrityReport = z.object({ v: z.literal(1), at: Instant, values: IntegrityValues }).strict();
export type IntegrityReport = z.infer<typeof IntegrityReport>;

/** `sha256` is `epochSha256` of the signed set. */
export const ManifestEpoch = z.object({ scope: ScopeName, tier: z.enum(["strict", "standard"]), epoch: z.number().int().min(1), sha256: Sha256 }).strict();
export type ManifestEpoch = z.infer<typeof ManifestEpoch>;

/** A `standard` entry only beside the `strict` one of its scope: a standard chain is checked against the strict signers. */
function standardBesideStrict(epochs: readonly ManifestEpoch[], ctx: z.core.$RefinementCtx): void {
  const strict = new Set(epochs.filter((entry) => entry.tier === "strict").map((entry) => entry.scope));
  if (epochs.every((entry) => entry.tier === "strict" || strict.has(entry.scope))) return;
  ctx.addIssue({ code: "custom", message: "sealed-manifest-standard-without-strict" });
}

/** Instance-wide, without `scope` (16.1 S4, Q14); namespace `groundnote-sealed-manifest`. */
export const SealedManifest = z.object({
  v: z.literal(1),
  instance: ScopeName,
  seq: z.number().int().min(1).max(2 ** 31 - 1),
  at: Instant,
  values: IntegrityValues,
  epochs: z.array(ManifestEpoch).min(1).max(512).superRefine(sortedBy((entry: ManifestEpoch) => [entry.scope, entry.tier])).superRefine(standardBesideStrict),
}).strict();
export type SealedManifest = z.infer<typeof SealedManifest>;

/** The manifest's own bound beside `SignedText`, in UTF-8 bytes of its signed text, not in UTF-16 units (S11). */
export const MAX_MANIFEST_BYTES = 32_768;
export const ManifestText = z.string().min(1).refine((text) => Buffer.byteLength(text, "utf8") <= MAX_MANIFEST_BYTES, { message: "sealed-manifest-too-large" });
/** One per scope the manifest's `epochs` name. */
export const ManifestSignature = z.object({ scope: ScopeName, signature: SignedText }).strict();
export type ManifestSignature = z.infer<typeof ManifestSignature>;

/**
 * Namespace → schema; `ssh-keygen -Y verify -n` binds a signature to exactly one of them. The channel
 * (`groundnote-sealed-channel`) and enrollment (`groundnote-sealed-enroll`) signatures are no statements and stay outside (D425);
 * the dropped `groundnote-sealed-revocation-head` is never used again (D427).
 */
export const SEALED_STATEMENTS = {
  "groundnote-sealed-set": RecipientSet,
  "groundnote-sealed-confirm": SealedConfirm,
  "groundnote-sealed-attest": SealedAttest,
  "groundnote-sealed-dates": SealedDates,
  "groundnote-sealed-seal": SealedSeal,
  "groundnote-sealed-dismiss": SealedDismiss,
  "groundnote-sealed-revoke": SealedRevoke,
  "groundnote-sealed-pin": SealedPinConfirm,
  "groundnote-sealed-revoke-receipt": SealedRevokeReceipt,
  "groundnote-sealed-op": SealedOperation,
  "groundnote-sealed-outcome": SealedReleaseOutcome,
  "groundnote-sealed-delivery": SealedDelivery,
  "groundnote-sealed-reseal-start": SealedResealStart,
  "groundnote-sealed-reseal-map": SealedResealMap,
  "groundnote-sealed-reseal-end": SealedResealEnd,
  "groundnote-sealed-holder-state": SealedHolderState,
  "groundnote-sealed-revocation-list": SealedRevocationList,
  "groundnote-sealed-manifest": SealedManifest,
} as const;
export type SealedNamespace = keyof typeof SEALED_STATEMENTS;
export type SealedStatementOf<N extends SealedNamespace> = z.infer<(typeof SEALED_STATEMENTS)[N]>;
