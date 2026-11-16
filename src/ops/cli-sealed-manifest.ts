import { closeSync, constants, existsSync, fstatSync, openSync, readdirSync, readSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { writeAtomically } from "../sealed/atomic-file.js";
import { parseSignedStatement } from "../sealed/chain.js";
import { entryDiff, manifestEpochs, manifestSeq, verifyManifestScope, type EpochAnswer, type GroupDiff, type ManifestPins } from "../sealed/manifest.js";
import { notInFuture } from "../sealed/operation.js";
import { checkPrivate, openPinStore, ownUid, PinStoreError, withLock } from "../sealed/pin-store.js";
import { signatureKeyBlob, verifySshSignature } from "../sealed/ssh-signature.js";
import { Account, Digest, MAX_MANIFEST_BYTES, ManifestSignature, Sha256, SshFingerprint, sshKeyBlob, type IntegrityValues, type SealedManifest, type SshPublicKey } from "../sealed/statements.js";
import { sha256Hex } from "./cli-sealed-dates.js";
import { JSON_FLAG } from "./cli-args.js";
import { cliConfigPath } from "./cli-credentials.js";
import { callOps } from "./cli-grants.js";
import { CommandError, CommandUsageError, emit, EXIT, isRecord, jsonLine, type CommandIo, type OpsCall, visible } from "./cli-io.js";
import type { SignBytes } from "./cli-sealed-create.js";
import { signingStart, sshSignWith, type SigningStart } from "./cli-sealed-sign.js";
import { ManifestAnswer } from "./doctor/manifest-checks.js";

/**
 * `groundnote sealed manifest draft|show|submit|verify|sign` (architecture.md §16.16, 4f-1d). The host drafts the
 * integrity manifest from its report and stores it after the signatures; `verify` and `sign` run on the operator's
 * machine and check a draft against the own pins and the own last signed manifest (`checkDraft`), showing only the
 * changes, every string made visible; `sign` signs only what it showed, after a `ja` per changed group.
 */

const NAMESPACE = "groundnote-sealed-manifest";
/** The own last signed manifest, its signed bytes, in the pin store's directory of the instance (S5). */
export const MANIFEST_FILE = "manifest.json";
/** The file `sign` writes and `submit` reads: the signatures of one draft, bound to it by the hash of its bytes. */
export const SIGNATURES_FORMAT = "groundnote-sealed-manifest-signatures/1";
/** The directories that hold a store's overlays (S13): the rule applies to them, not to the roots beside them. */
const OVERLAY_DIRS = new Set(["overlay2", "io.containerd.snapshotter.v1.overlayfs"]);
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** A signatures file: at most 512 entries of a scope name and a signature of at most 4096 characters, with room for JSON. */
const MAX_SIGNATURES_BYTES = 512 * 4_352;

const DraftAnswer = z
  .object({
    namespace: z.literal(NAMESPACE),
    seq: z.number().int().positive(),
    statement: z.string(),
    heads: z.array(z.object({ scope: ScopeName, strict: z.number().int().nullable(), standard: z.number().int().nullable() }).strict()),
  })
  .strict();
const SubmitAnswer = z.object({ seq: z.number().int().positive(), statement_sha256: Sha256 }).strict();
export const SignaturesFile = z.object({ format: z.literal(SIGNATURES_FORMAT), statement_sha256: Sha256, signatures: z.array(ManifestSignature).min(1).max(512) }).strict();

type AlarmReason = "refused" | "store" | "answer" | "expect";

/** Exit 3: the draft or the host's answer is not what the pins and the own last manifest allow. */
export class ManifestAlarm extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly reason: AlarmReason | null = null,
  ) {
    super(message);
  }
}

function fromStore<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof PinStoreError) throw new CommandError(error.code, error.detail);
    throw error;
  }
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * A file of the host or the user read up to `max` bytes and one more, never whole (S4 of the review of 4f-1d-1): null
 * when it holds more than `max`.
 */
function readBounded(path: string, what: string, max: number): Buffer | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    return readFd(fd, max);
  } catch {
    throw new CommandUsageError(`cannot read the ${what} ${path}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** An open file read up to `max` bytes and one more: null when it holds more than `max`. */
function readFd(fd: number, max: number): Buffer | null {
  const buffer = Buffer.alloc(max + 1);
  let filled = 0;
  let read = 1;
  while (read > 0 && filled < buffer.length) {
    read = readSync(fd, buffer, filled, buffer.length - filled, null);
    filled += read;
  }
  return filled > max ? null : buffer.subarray(0, filled);
}

function utf8(bytes: Buffer, path: string): string {
  try {
    return STRICT_UTF8.decode(bytes);
  } catch {
    throw new CommandError("sealed-statement-not-canonical", `${path} is not UTF-8`);
  }
}

/**
 * A host string as a JSON string made visible: quotes and backslashes escaped, so a `"` cannot close the string and
 * forge the fields after it (S1 of the security review of 4f-1d-1), then every invisible code point as `[U+XXXX]`.
 */
function quoted(text: string): string {
  return visible(JSON.stringify(text));
}

/** A host text as it looks, every string leaf and key through `quoted()` (S2 of 4f-1a), so no character can hide an entry. */
export function shown(value: unknown): string {
  if (typeof value === "string") return quoted(value);
  if (Array.isArray(value)) return `[${value.map(shown).join(", ")}]`;
  if (isRecord(value)) return `{${Object.entries(value).map(([key, entry]) => `${quoted(key)}: ${shown(entry)}`).join(", ")}}`;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "null";
}

/** The lines of `entryDiff` per group: added, removed and changed entries (S16), a snap from outside the store marked (S21). */
export function diffLines(diffs: readonly GroupDiff[]): string[] {
  const lines: string[] = [];
  const mark = (outside: boolean): string => (outside ? "  (a revision installed from a file outside the store)" : "");
  for (const diff of diffs) {
    lines.push(`${diff.group}: ${String(diff.added.length)} added, ${String(diff.removed.length)} removed, ${String(diff.changed.length)} changed`);
    for (const entry of diff.added) lines.push(`  + ${quoted(entry.key)} ${shown(entry.value)}${mark(entry.outsideStore)}`);
    for (const entry of diff.removed) lines.push(`  - ${quoted(entry.key)} ${shown(entry.value)}`);
    for (const entry of diff.changed) lines.push(`  ~ ${quoted(entry.key)} ${shown(entry.before)} -> ${shown(entry.after)}${mark(entry.outsideStore)}`);
  }
  return lines;
}

/** The diff of a `--json` line, its field names in the CLI's snake case (R4 of the review of 4f-1d-1). */
function diffJson(diffs: readonly GroupDiff[]): unknown[] {
  return diffs.map((diff) => ({
    group: diff.group,
    added: diff.added.map((entry) => ({ key: entry.key, value: entry.value, outside_store: entry.outsideStore })),
    removed: diff.removed.map((entry) => ({ key: entry.key, value: entry.value, outside_store: entry.outsideStore })),
    changed: diff.changed.map((entry) => ({ key: entry.key, before: entry.before, after: entry.after, outside_store: entry.outsideStore })),
  }));
}

function parseManifest(bytes: Buffer): { ok: true; manifest: SealedManifest } | { ok: false; code: string } {
  if (bytes.byteLength > MAX_MANIFEST_BYTES) return { ok: false, code: "sealed-statement-invalid" };
  const parsed = parseSignedStatement(NAMESPACE, bytes);
  return parsed.ok ? { ok: true, manifest: parsed.statement } : { ok: false, code: parsed.code };
}

export interface OwnLast {
  manifest: SealedManifest;
  sha256: string;
}

/** The own last signed manifest of `instance` under the pin root (0600 in a 0700 directory), or null before the first. */
export function readOwnLast(root: string, instance: string): OwnLast | null {
  const path = join(root, instance, MANIFEST_FILE);
  try {
    checkPrivate(path, "file");
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  checkPrivate(root, "dir");
  checkPrivate(join(root, instance), "dir");
  let bytes: Buffer | null;
  try {
    bytes = readBounded(path, "own last signed manifest", MAX_MANIFEST_BYTES);
  } catch {
    // R8 of the review of 4f-1d-1: a file of the store that cannot be read is the store's fault, not a usage error.
    throw new PinStoreError("sealed-pin-store-corrupt", `${path} cannot be read`);
  }
  const parsed = bytes === null ? null : parseManifest(bytes);
  if (bytes === null || parsed === null || !parsed.ok || parsed.manifest.instance !== instance) throw new PinStoreError("sealed-pin-store-corrupt", `${path} holds no signed manifest of ${instance}`);
  return { manifest: parsed.manifest, sha256: sha256Hex(utf8(bytes, path)) };
}

/** How a draft's `seq` stands to the own last: the next one, the same bytes again, or a re-sign after a moved head. */
type SeqKind = "next" | "repeat" | "resign";

/**
 * Every epoch per scope and tier of the own last also in `next`, none lower and at least one higher or new, of the same
 * instance: the host's heads moved after the own last was signed (`409 sealed-head-moved`), so the same `seq` comes
 * again with other bytes (R1 of the review of 4f-1d-2, decided by the orchestrator, 2026-11-15). A scope and tier the
 * own last did not name counts as higher, since the host answers a newly named head so too (S4 of the security review
 * of 4f-1d-2, decided by the orchestrator, 2026-11-15); `checkEpochs` holds it to the pin here.
 */
function headsMoved(last: SealedManifest, next: SealedManifest): boolean {
  for (const old of last.epochs) {
    const now = next.epochs.find((entry) => entry.scope === old.scope && entry.tier === old.tier);
    if (now === undefined || now.epoch < old.epoch) return false;
  }
  const higher = next.epochs.some((now) => {
    const old = last.epochs.find((entry) => entry.scope === now.scope && entry.tier === now.tier);
    return old === undefined || now.epoch > old.epoch;
  });
  return higher && last.instance === next.instance;
}

/** `seq` exactly one above the own last, the same bytes again (a second signer on this machine) or a re-sign after a moved head; S5 of 4f-1a. */
function checkSeq(last: OwnLast | null, next: SealedManifest, sha256: string): SeqKind {
  if (last === null) return "next";
  const rule = manifestSeq({ seq: last.manifest.seq, sha256: last.sha256 }, { seq: next.seq, sha256 });
  if (!rule.ok) {
    if (next.seq === last.manifest.seq && headsMoved(last.manifest, next)) return "resign";
    const how = next.seq < last.manifest.seq ? "below the own last signed manifest" : "the seq of the own last signed manifest with other bytes, and no re-sign after a moved head (every epoch of it kept, at least one higher or newly named and pinned here)";
    throw new ManifestAlarm("sealed-manifest-seq", `the draft has seq ${String(next.seq)}, ${how} (seq ${String(last.manifest.seq)})`);
  }
  if (next.seq > last.manifest.seq + 1) throw new ManifestAlarm("sealed-manifest-seq", `the draft has seq ${String(next.seq)}, more than one above the own last signed manifest (seq ${String(last.manifest.seq)}); a host cannot spend the seq range ahead`);
  return rule.repeat ? "repeat" : "next";
}

/** Every scope pinned here for `instance`. */
function pinnedScopes(root: string, instance: string): string[] {
  try {
    return readdirSync(join(root, instance), { withFileTypes: true }).filter((entry) => entry.isDirectory() && ScopeName.safeParse(entry.name).success).map((entry) => entry.name);
  } catch (error) {
    if (!missing(error)) throw error;
    return [];
  }
}

/** Every scope the draft names and every scope pinned here for `instance`: a pinned scope the draft leaves out is behind. */
function scopesOf(root: string, instance: string, manifest: SealedManifest): string[] {
  return [...new Set([...manifest.epochs.map((entry) => entry.scope), ...pinnedScopes(root, instance)])].sort();
}

/** Per scope and tier the draft's epoch against the own pin history (`manifestEpochs`): fork and host behind are alarms, pin behind a stop. */
function checkEpochs(root: string, instance: string, manifest: SealedManifest): void {
  const found: { answer: EpochAnswer; text: string }[] = [];
  for (const scope of scopesOf(root, instance, manifest)) {
    const store = fromStore(() => openPinStore({ root, instance, scope, create: false }));
    const history = (tier: "strict" | "standard"): ManifestPins["strict"] => fromStore(() => store.history(tier)).map((pin) => ({ epoch: pin.set.epoch, sha256: pin.sha256 }));
    const pins: ManifestPins = { strict: history("strict"), standard: history("standard") };
    const answers = manifestEpochs(manifest, scope, pins);
    for (const tier of ["strict", "standard"] as const) {
      const answer = answers[tier];
      if (answer === null || answer === "equal") continue;
      const named = manifest.epochs.find((entry) => entry.scope === scope && entry.tier === tier)?.epoch;
      const pin = pins[tier].reduce((top, entry) => Math.max(top, entry.epoch), 0);
      found.push({ answer, text: `${scope} ${tier}: the draft names ${named === undefined ? "no epoch" : `epoch ${String(named)}`}, the pin here is ${pin === 0 ? "empty" : `at epoch ${String(pin)}`}` });
    }
  }
  const of = (answer: EpochAnswer): string[] => found.filter((entry) => entry.answer === answer).map((entry) => entry.text);
  if (of("fork").length > 0) throw new ManifestAlarm("sealed-chain-fork", `${of("fork").join("; ")}, with another hash than the pin history here`);
  if (of("behind").length > 0) throw new ManifestAlarm("sealed-host-behind-pin", of("behind").join("; "));
  if (of("ahead").length > 0) throw new CommandError("sealed-pin-behind", `${of("ahead").join("; ")}; run groundnote sealed chain pin first`);
}

/**
 * What no signature may cover: a key or principals file the reporter refused (sshd may read a key the report does not
 * show), a store's overlay directory not root's or traversable by others (S13) and every entry of `overlays_unguarded`
 * (S23, S28). Each line names the place, made visible.
 */
export function unsignable(values: IntegrityValues): { reason: AlarmReason; lines: string[] } | null {
  const refused: string[] = [];
  const file = (account: string, path: string, why: string | undefined): void => {
    if (why !== undefined) refused.push(`${quoted(account)}: ${quoted(path)} refused (${why})`);
  };
  if (values.accounts.ca_keys !== null) file("TrustedUserCAKeys", values.accounts.ca_keys.path, values.accounts.ca_keys.refused);
  for (const login of values.accounts.login) {
    if (login.ca_keys !== null) file(login.account, login.ca_keys.path, login.ca_keys.refused);
    for (const key of login.key_files) file(login.account, key.path, key.refused);
    for (const principals of login.principals) file(login.account, principals.path, principals.refused);
  }
  if (refused.length > 0) return { reason: "refused", lines: refused };
  const store = values.stores
    .filter((entry) => OVERLAY_DIRS.has(basename(entry.path)) && (entry.owner !== "root" || (Number.parseInt(entry.mode, 8) & 0o001) !== 0))
    .map((entry) => `store ${quoted(entry.path)} is ${quoted(entry.owner)} ${entry.mode}; the directory that holds the overlays must be root's without x for others`);
  const overlays = values.overlays_unguarded.map((path) => `overlay path ${quoted(path)} has no level above it that is root's without x for others`);
  return store.length + overlays.length > 0 ? { reason: "store", lines: [...store, ...overlays] } : null;
}

const REFUSED_HINT =
  "a refused key or principals file is no file without keys: sshd may read a key there that the report cannot show, so this report cannot be signed. Fix owner, mode or place of each file (on RHEL-like systems the account operator, gid 0, has the home /root and shows root's authorized_keys as refused unreadable: give operator another home or remove root's authorized_keys there), let the reporter run again and draft anew (docs/guide/host-integrity.md)";
const STORE_HINT = "a container could reach another container's files through such a path (CVE-2021-41091); make the directories root's without x for others, let the reporter run again and draft anew (docs/guide/host-integrity.md)";

/** The expectation file of `--expect` for a manifest (16.16 4f-1d-3, b6). */
export const MANIFEST_EXPECT_FORMAT = "groundnote-sealed-manifest-expect/1";
const MAX_EXPECT_BYTES = 1024 * 1024;
const ManifestExpectFile = z
  .object({
    format: z.literal(MANIFEST_EXPECT_FORMAT),
    instance: ScopeName,
    image_digest: Digest,
    keys: z.array(z.object({ account: Account, fingerprint: SshFingerprint }).strict()).max(4096),
    ca_keys: z.array(SshFingerprint).max(64),
  })
  .strict();
export type ManifestExpect = z.infer<typeof ManifestExpectFile>;

/**
 * Reads `--expect`: a regular file of the own user, closed to group and others, of this instance, as the expectation of
 * `sealed chain verify` is; the image digest comes from the release's `image-digest.txt`, the fingerprints from the
 * person's own keys, never from the host.
 */
export function readManifestExpect(path: string, instance: string): ManifestExpect {
  let fd: number;
  try {
    // S4 of the security review of 4f-1d-3: no symlink followed, and the checks on the descriptor that is read. R3 of
    // its follow-up round: O_NONBLOCK, so a FIFO does not hang the open and is refused below as no regular file.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ELOOP") throw new CommandError("sealed-expect-permissions", `${path} is a symlink`);
    throw new CommandError("sealed-expect-invalid", `cannot read the expectation ${path}`);
  }
  let bytes: Buffer | null;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new CommandError("sealed-expect-permissions", `${path} is no regular file`);
    if (stat.uid !== ownUid()) throw new CommandError("sealed-expect-permissions", `${path} is owned by another user`);
    if ((stat.mode & 0o077) !== 0) throw new CommandError("sealed-expect-permissions", `${path} is open to group or others (chmod 600)`);
    bytes = readFd(fd, MAX_EXPECT_BYTES);
  } finally {
    closeSync(fd);
  }
  if (bytes === null) throw new CommandError("sealed-expect-invalid", `${path} holds more than ${String(MAX_EXPECT_BYTES)} bytes`);
  let value: unknown;
  try {
    value = JSON.parse(STRICT_UTF8.decode(bytes));
  } catch {
    throw new CommandError("sealed-expect-invalid", `${path} is not JSON`);
  }
  const parsed = ManifestExpectFile.safeParse(value);
  if (!parsed.success) throw new CommandError("sealed-expect-invalid", `${path} is no ${MANIFEST_EXPECT_FORMAT}`);
  if (parsed.data.instance !== instance) throw new CommandError("sealed-expect-invalid", `${path} is for instance ${parsed.data.instance}, --instance is ${instance}`);
  return parsed.data;
}

/** Both directions of a set comparison, each map from an entry's key to its text: in the draft and not expected, expected and not in the draft. */
function setLines(what: string, actual: ReadonlyMap<string, string>, expected: ReadonlyMap<string, string>): string[] {
  return [
    ...[...actual].filter(([key]) => !expected.has(key)).map(([, text]) => `${what} in the draft, not expected: ${text}`),
    ...[...expected].filter(([key]) => !actual.has(key)).map(([, text]) => `${what} expected, not in the draft: ${text}`),
  ];
}

/** Neither an account nor a fingerprint holds a space (their schemas), so the pair joined by one is unambiguous. */
function keyed(account: string, fingerprint: string): [string, string] {
  return [`${account} ${fingerprint}`, `${quoted(account)} ${quoted(fingerprint)}`];
}

/**
 * The draft against `--expect` (b6): the digest of `image.repo_digest` equal to the release's image index digest, and
 * the SSH key fingerprints of every login account's key files and of TrustedUserCAKeys compared as sets, so a key
 * nobody expected and an expected key the draft lacks are both named. Empty when everything matches.
 */
export function expectMismatch(values: IntegrityValues, expected: ManifestExpect): string[] {
  const lines: string[] = [];
  const digest = values.image.repo_digest.slice(values.image.repo_digest.indexOf("@") + 1);
  if (digest !== expected.image_digest) lines.push(`image: the draft names ${quoted(values.image.repo_digest)}, the release's image index digest is ${expected.image_digest}`);
  // S2 of the security review of 4f-1d-3 (decided by the orchestrator, 2026-11-15): sshd takes keys from such a command
  // that no key file shows, so the fingerprints could not be all the keys it accepts.
  const { sshd } = values.accounts;
  if (sshd.authorizedkeyscommand !== "none") lines.push(`AuthorizedKeysCommand is ${quoted(sshd.authorizedkeyscommand)}: sshd accepts keys from it that no key file shows, so --expect cannot cover them`);
  // As built, Match blocks (decided by the orchestrator, 2026-11-16): a principals command decides which principals of
  // a certificate count, and an account's own command (a Match User or Group block) counts like the global one.
  if (sshd.authorizedprincipalscommand !== "none") lines.push(`AuthorizedPrincipalsCommand is ${quoted(sshd.authorizedprincipalscommand)}: sshd accepts certificates through it that no principals file shows, so --expect cannot cover them`);
  for (const login of values.accounts.login) {
    if (login.authorizedkeyscommand !== null && login.authorizedkeyscommand !== "none") lines.push(`AuthorizedKeysCommand of ${quoted(login.account)} is ${quoted(login.authorizedkeyscommand)}: sshd accepts keys from it that no key file shows, so --expect cannot cover them`);
    if (login.authorizedprincipalscommand !== null && login.authorizedprincipalscommand !== "none") lines.push(`AuthorizedPrincipalsCommand of ${quoted(login.account)} is ${quoted(login.authorizedprincipalscommand)}: sshd accepts certificates through it that no principals file shows, so --expect cannot cover them`);
  }
  const actualKeys = new Map(values.accounts.login.flatMap((login) => login.key_files.flatMap((file) => file.keys.map((key) => keyed(login.account, key)))));
  const expectedKeys = new Map(expected.keys.map((key) => keyed(key.account, key.fingerprint)));
  lines.push(...setLines("key", actualKeys, expectedKeys));
  const ca = (keys: readonly string[]): Map<string, string> => new Map(keys.map((key) => [key, quoted(key)]));
  lines.push(...setLines("TrustedUserCAKeys key", ca(values.accounts.ca_keys?.keys ?? []), ca(expected.ca_keys)));
  // An account's own CA file (a Match User or Group block) is held to the same expected CA keys as the global one.
  for (const login of values.accounts.login) {
    if (login.ca_keys !== null) lines.push(...setLines(`TrustedUserCAKeys key of ${quoted(login.account)}`, ca(login.ca_keys.keys), ca(expected.ca_keys)));
  }
  return lines;
}

const EXPECT_HINT = "the draft is not what the release and your own keys say; sign nothing, find out on the host which image runs and which keys sshd accepts (docs/guide/host-integrity.md)";

export interface CheckedDraft {
  manifest: SealedManifest;
  bytes: Buffer;
  sha256: string;
  /** No own last signed manifest: the `seq` is shown and needs its own confirmation. */
  first: boolean;
  /** The same bytes as the own last signed manifest. */
  repeat: boolean;
  /** The same `seq` as the own last with other bytes after the host's heads moved (R1 of the review of 4f-1d-2). */
  resign: boolean;
  /** `--expect` given and matched: image digest and key fingerprints compared with values from outside the host. */
  expected: boolean;
  diff: GroupDiff[];
}

/**
 * The checks of `verify` and `sign` before anything is shown (16.16 4f-1d): the bytes parsed strict, `instance`, `seq`
 * against the own last, the epochs per scope and tier against the own pins, then what no signature may cover, then
 * `--expect`; the diff against the own last signed manifest, never against one the host names. A refused key file comes
 * before `--expect`, since its keys are unknown and would read as missing.
 */
export function checkDraft(bytes: Buffer, instance: string, root: string, expect: ManifestExpect | null = null): CheckedDraft {
  const parsed = parseManifest(bytes);
  if (!parsed.ok) throw new ManifestAlarm(parsed.code, "the draft is no canonical integrity manifest");
  const manifest = parsed.manifest;
  if (manifest.instance !== instance) throw new ManifestAlarm("sealed-instance-mismatch", `the draft names instance ${visible(manifest.instance)}, --instance is ${instance}`);
  const sha256 = sha256Hex(utf8(bytes, "the draft"));
  const last = fromStore(() => readOwnLast(root, instance));
  const kind = checkSeq(last, manifest, sha256);
  checkEpochs(root, instance, manifest);
  const refused = unsignable(manifest.values);
  if (refused !== null) {
    throw new ManifestAlarm("sealed-manifest-mismatch", `${refused.lines.join("; ")}; ${refused.reason === "refused" ? REFUSED_HINT : STORE_HINT}`, refused.reason);
  }
  const unexpected = expect === null ? [] : expectMismatch(manifest.values, expect);
  if (unexpected.length > 0) throw new ManifestAlarm("sealed-manifest-mismatch", `${unexpected.join("; ")}; ${EXPECT_HINT}`, "expect");
  return { manifest, bytes, sha256, first: last === null, repeat: kind === "repeat", resign: kind === "resign", expected: expect !== null, diff: entryDiff(last?.manifest ?? null, manifest) };
}

function pinRoot(io: CommandIo, given: string | undefined): string {
  return given === undefined ? join(dirname(cliConfigPath(io)), "sealed-pins") : resolve(io.cwd, given);
}

function instanceOf(value: string | undefined): string {
  const name = ScopeName.safeParse(value);
  if (!name.success) throw new CommandUsageError("--instance <name> with the instance's name is required");
  return name.data;
}

/** The checked draft on stderr: the `seq` rule, then only the changes against the own last signed manifest. */
function showChecked(io: CommandIo, draft: CheckedDraft): void {
  const lines = [`draft seq ${String(draft.manifest.seq)} of ${draft.manifest.instance}, at ${quoted(draft.manifest.at)}: epochs equal to the pins here, nothing refused`];
  if (draft.expected) lines.push("--expect: the image digest is the release's, no AuthorizedKeysCommand or AuthorizedPrincipalsCommand, every key and TrustedUserCAKeys fingerprint is expected and every expected one is there; the rest only you can judge");
  if (draft.first) {
    lines.push(`FIRST manifest on this machine: no own last signed manifest to compare with, so seq ${String(draft.manifest.seq)} is only the host's word and the seq bound does not hold`);
    lines.push("every entry is shown: check the full content below entry by entry, not only what looks changed");
    if (!draft.expected) lines.push("without --expect neither the image digest nor the key fingerprints were compared with the release's image-digest.txt and your own keys");
  } else if (draft.repeat) lines.push("the same bytes as the own last signed manifest: nothing changed");
  else if (draft.resign) lines.push(`re-sign of seq ${String(draft.manifest.seq)} after head moved: the own last signed manifest has this seq with other bytes, every epoch of it is kept here and at least one is higher or newly named and pinned here; the changes against it below`);
  else if (draft.diff.length === 0) lines.push("no change against the own last signed manifest");
  lines.push(...diffLines(draft.diff));
  lines.push("every host string is shown as a JSON string: quotes and control characters escaped (\\\" and \\u001b), bidi, zero-width and other invisible characters as [U+XXXX]; look-alike letters and private use characters are shown as they look");
  io.stderr(lines.map((line) => `${line}\n`).join(""));
}

function alarmOut(io: CommandIo, json: boolean | undefined, alarm: ManifestAlarm): number {
  io.stderr(`ALARM ${visible(alarm.code)}${alarm.reason === null ? "" : ` (${alarm.reason})`}: ${visible(alarm.message)}\n`);
  if (json === true) io.stdout(`${jsonLine({ error: alarm.code, message: alarm.message, ...(alarm.reason === null ? {} : { reason: alarm.reason }) })}\n`);
  return EXIT.verifyFailed;
}

function verify(args: string[], io: CommandIo): number {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, file: { type: "string" }, instance: { type: "string" }, expect: { type: "string" }, "pin-dir": { type: "string" } } });
  if (positionals.length > 0 || values.file === undefined) throw new CommandUsageError("sealed manifest verify needs --file <draft> and --instance <name>");
  const instance = instanceOf(values.instance);
  const file = resolve(io.cwd, values.file);
  const expect = values.expect === undefined ? null : readManifestExpect(resolve(io.cwd, values.expect), instance);
  let draft: CheckedDraft;
  try {
    const bytes = readBounded(file, "draft", MAX_MANIFEST_BYTES);
    if (bytes === null) throw new ManifestAlarm("sealed-statement-invalid", `the draft holds more than ${String(MAX_MANIFEST_BYTES)} bytes`);
    draft = checkDraft(bytes, instance, pinRoot(io, values["pin-dir"]), expect);
  } catch (error) {
    if (error instanceof ManifestAlarm) return alarmOut(io, values.json, error);
    throw error;
  }
  emit(io, values.json, { instance, seq: draft.manifest.seq, statement_sha256: draft.sha256, first: draft.first, repeat: draft.repeat, resign: draft.resign, expected: draft.expected, diff: diffJson(draft.diff) }, () => {
    showChecked(io, draft);
  });
  return EXIT.ok;
}

/** Never overwrites: a drafted file may be what a person is about to check and sign. */
function writeNew(path: string, content: string): void {
  try {
    writeFileSync(path, content, { flag: "wx", mode: 0o644 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") throw new CommandError("target-exists", `${path} exists; sealed manifest never overwrites`);
    throw error;
  }
}

function answerOf<T>(schema: z.ZodType<T>, answer: unknown, what: string): T {
  const parsed = schema.safeParse(answer);
  if (!parsed.success) throw new CommandError("unexpected-response", `the ${what} answer has an unknown shape`);
  return parsed.data;
}

async function draft(args: string[], io: CommandIo, ops: () => OpsCall): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, out: { type: "string" } } });
  if (positionals.length > 0) throw new CommandUsageError("sealed manifest draft takes no argument");
  const answer = answerOf(DraftAnswer, await callOps(ops, "sealedManifestDraft"), "draft");
  const out = resolve(io.cwd, values.out ?? `manifest-${String(answer.seq)}.json`);
  writeNew(out, answer.statement);
  emit(io, values.json, { ...answer, file: out }, () => {
    const head = (epoch: number | null): string => (epoch === null ? "none" : `epoch ${String(epoch)}`);
    const lines = [`drafted integrity manifest seq ${String(answer.seq)} to ${out}`];
    for (const entry of answer.heads) lines.push(`  ${quoted(entry.scope)}: strict ${head(entry.strict)}, standard ${head(entry.standard)}`);
    lines.push(`check it on your own machine first: groundnote sealed manifest verify --file ${out} --instance <name>`);
    io.stderr(lines.map((line) => `${line}\n`).join(""));
  });
  return EXIT.ok;
}

async function show(args: string[], io: CommandIo, ops: () => OpsCall): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: JSON_FLAG });
  if (positionals.length > 0) throw new CommandUsageError("sealed manifest show takes no argument");
  const answer = answerOf(ManifestAnswer, await callOps(ops, "sealedManifest"), "manifest");
  emit(io, values.json, answer, () => {
    const stored = answer.manifest;
    if (stored === null) {
      io.stderr("no integrity manifest is stored\n");
      return;
    }
    const lines = [`integrity manifest seq ${String(stored.seq)}, submitted ${quoted(stored.submitted_at)}, signed for ${stored.signatures.map((entry) => quoted(entry.scope)).join(", ")}`];
    const parsed = parseManifest(Buffer.from(stored.statement, "utf8"));
    if (parsed.ok) lines.push(...diffLines(entryDiff(null, parsed.manifest)));
    else lines.push(`the stored statement does not parse (${parsed.code}): compare nothing from it`);
    io.stderr(lines.map((line) => `${line}\n`).join(""));
  });
  return EXIT.ok;
}

function readSignatures(path: string, statementSha256: string): z.infer<typeof SignaturesFile>["signatures"] {
  const bytes = readBounded(path, "signatures file", MAX_SIGNATURES_BYTES);
  if (bytes === null) throw new CommandUsageError(`${path} holds more than ${String(MAX_SIGNATURES_BYTES)} bytes`);
  let value: unknown;
  try {
    value = JSON.parse(STRICT_UTF8.decode(bytes));
  } catch {
    // Not UTF-8 and not JSON alike (R6 of the review of 4f-1d-1): either way no signatures file.
    throw new CommandUsageError(`${path} is not JSON`);
  }
  const parsed = SignaturesFile.safeParse(value);
  if (!parsed.success) throw new CommandUsageError(`${path} is no signatures file {format: "${SIGNATURES_FORMAT}", statement_sha256, signatures: [{scope, signature}]}`);
  if (parsed.data.statement_sha256 !== statementSha256) throw new CommandUsageError(`${path} holds the signatures of another draft`);
  return parsed.data.signatures;
}

/**
 * Sends statement and signatures (16.16 4f-1d). After `409 sealed-head-moved` nothing is stored and a new draft is
 * signed only after `verify` against the own pins; after `409 sealed-chain-fork` nothing is signed again (S5 of 4f-1c).
 */
async function submit(args: string[], io: CommandIo, ops: () => OpsCall): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, signatures: { type: "string" } } });
  if (positionals.length !== 1 || values.signatures === undefined) throw new CommandUsageError("sealed manifest submit needs the draft and --signatures <file>");
  const file = resolve(io.cwd, positionals[0] ?? "");
  const bytes = readBounded(file, "draft", MAX_MANIFEST_BYTES);
  // R7 of the review of 4f-1d-1: a draft that is too large or does not parse is the alarm `verify` raises, exit 3.
  if (bytes === null) return alarmOut(io, values.json, new ManifestAlarm("sealed-statement-invalid", `${file} holds more than ${String(MAX_MANIFEST_BYTES)} bytes; nothing sent`));
  const parsed = parseManifest(bytes);
  if (!parsed.ok) return alarmOut(io, values.json, new ManifestAlarm(parsed.code, `${file} is no canonical integrity manifest; nothing sent`));
  const statement = utf8(bytes, file);
  const sha256 = sha256Hex(statement);
  const signatures = readSignatures(resolve(io.cwd, values.signatures), sha256);
  let body: unknown;
  try {
    body = await callOps(ops, "sealedManifestSubmit", { body: { statement, signatures } });
  } catch (error) {
    if (!(error instanceof CommandError) || error.status !== 409) throw error;
    if (error.code === "sealed-chain-fork") {
      return alarmOut(io, values.json, new ManifestAlarm("sealed-chain-fork", "the host holds another epoch at a head this draft names: a fork; nothing stored, sign nothing again and compare the chains with groundnote sealed chain verify"));
    }
    if (error.code === "sealed-head-moved") {
      throw new CommandError("sealed-head-moved", "the host's heads moved since the draft; nothing stored. Draft anew and sign the new draft with groundnote sealed manifest sign, which checks it against the pins here before it signs");
    }
    throw error;
  }
  const answer = answerOf(SubmitAnswer, body, "submit");
  // S3 of the review of 4f-1d-1: the host names what it stored; anything other than the draft sent is its word against ours.
  if (answer.seq !== parsed.manifest.seq || answer.statement_sha256 !== sha256) {
    return alarmOut(io, values.json, new ManifestAlarm("sealed-manifest-mismatch", `the host answers seq ${String(answer.seq)} and hash ${answer.statement_sha256} for the draft of seq ${String(parsed.manifest.seq)} and hash ${sha256}; check the stored manifest with groundnote sealed manifest show`, "answer"));
  }
  emit(io, values.json, answer, () => {
    io.stderr(`stored integrity manifest seq ${String(answer.seq)} (${answer.statement_sha256})\n`);
  });
  return EXIT.ok;
}

interface Taker {
  scope: string;
  start: SigningStart;
}

/**
 * `signingStart` once per scope with a strict entry in the draft (R3 of the review of the cut): `sealed-operation-signer`
 * there means only "not a signer of this scope", every other code ends the run, a key no scope takes is that code.
 */
function takers(io: CommandIo, input: { key: string; sshKeygen: string | undefined; root: string; instance: string }, manifest: SealedManifest): Taker[] {
  const scopes = [...new Set(manifest.epochs.filter((entry) => entry.tier === "strict").map((entry) => entry.scope))].sort();
  const taken: Taker[] = [];
  for (const scope of scopes) {
    try {
      taken.push({ scope, start: signingStart(io, { key: input.key, sshKeygen: input.sshKeygen, scope }, () => fromStore(() => openPinStore({ root: input.root, instance: input.instance, scope, create: false }))) });
    } catch (error) {
      if (error instanceof CommandError && error.code === "sealed-operation-signer") continue;
      throw error;
    }
  }
  if (taken.length === 0) throw new CommandError("sealed-operation-signer", "the key is no signer of the pinned strict epoch of any scope the draft names; nothing signed");
  return taken;
}

type Entry = z.infer<typeof ManifestSignature>;

/**
 * The `signing_key` of every recipient of the newest pinned epochs of every scope pinned here for `instance`, as the host
 * takes them from every stored head (R5 of the review of 4f-1d-2): a key that is also a holder's counts for no manifest.
 */
function holderKeysOf(root: string, instance: string): SshPublicKey[] {
  return pinnedScopes(root, instance).flatMap((scope) => {
    const pinned = fromStore(() => openPinStore({ root, instance, scope, create: false }).pinned());
    return [pinned.strict, pinned.standard].flatMap((epoch) => epoch?.set.recipients ?? []).flatMap((recipient) => ("signing_key" in recipient ? [recipient.signing_key] : []));
  });
}

/** One signature over the draft, checked with `verifyManifestScope` against the pinned strict epoch of every scope that took the key. */
async function checkedSignature(taken: readonly Taker[], instance: string, holderKeys: readonly SshPublicKey[], bytes: Buffer, signature: string): Promise<Entry[]> {
  const entries: Entry[] = [];
  for (const { scope, start } of taken) {
    const sha256 = fromStore(() => start.store.pinned().strict?.sha256);
    if (sha256 === undefined) throw new CommandError("sealed-pin-behind", `no strict epoch of ${scope} is pinned here; run groundnote sealed chain pin first`);
    const ctx = { keygen: start.keygen, instance, now: new Date(), verify: verifySshSignature };
    const checked = await verifyManifestScope(ctx, { set: start.strict, sha256 }, start.strict.signers, holderKeys, bytes, signature);
    if (!checked.ok) throw new CommandError(checked.code, `the signature does not hold for ${scope} against the pinned strict epoch ${String(start.strict.epoch)}; nothing written`);
    entries.push({ scope, signature });
  }
  return entries;
}

/** A `ja` or the end of the run: `sealed-op-declined`, nothing signed. */
async function confirm(io: CommandIo, what: string): Promise<void> {
  if ((await io.stdin.readLine(`${what}? type ja: `)).trim() !== "ja") throw new CommandError("sealed-op-declined", "no ja typed; nothing signed");
}

/** The first `seq` on its own, then one `ja` per changed group; a draft without a changed group gets one `ja` for the whole. */
async function confirmShown(io: CommandIo, draft: CheckedDraft): Promise<void> {
  const seq = String(draft.manifest.seq);
  if (draft.first) await confirm(io, `accept seq ${seq}, only the host's word, as the first manifest on this machine`);
  for (const diff of draft.diff) await confirm(io, `sign the ${diff.group} shown above`);
  if (draft.diff.length === 0) await confirm(io, `sign seq ${seq} with no change against the own last signed manifest`);
}

/**
 * The signatures file with this run's entries (R2 of the review of 4f-1d-2): the host takes exactly one per scope, so
 * an entry of the same scope by the same key is replaced (an ECDSA key signs anew each time), one by another key is a
 * usage error, as are a file of another draft and more than 512 entries. Run before signing and again under the lock.
 */
function mergeSignatures(path: string, sha256: string, key: string, entries: readonly Entry[]): Entry[] {
  const before = existsSync(path) ? readSignatures(path, sha256) : [];
  const own = sshKeyBlob(key);
  for (const old of before) {
    if (!entries.some((entry) => entry.scope === old.scope)) continue;
    if (signatureKeyBlob(old.signature)?.equals(own) !== true) throw new CommandUsageError(`${path} holds a signature of another key for ${quoted(old.scope)}; the host takes one signature per scope, so that scope is signed already: use another --signatures file or sign only other scopes`);
  }
  const merged = [...before.filter((old) => !entries.some((entry) => entry.scope === old.scope)), ...entries];
  if (merged.length > 512) throw new CommandUsageError(`${path} would hold more than 512 signatures; nothing written`);
  return merged;
}

/**
 * Under `manifest.lock` of the instance (read again there): the `seq` rule against the own last manifest and the
 * signatures file checked again, then the own last manifest written and only then the signatures file, so a failure
 * between the two leaves the anchor moved on and no signature out (S3 of the security review of 4f-1d-2).
 */
function keep(root: string, instance: string, draft: CheckedDraft, path: string, key: string, entries: readonly Entry[]): Entry[] {
  return fromStore(() =>
    withLock(join(root, instance), "manifest", () => {
      const kind = checkSeq(readOwnLast(root, instance), draft.manifest, draft.sha256);
      const merged = mergeSignatures(path, draft.sha256, key, entries);
      if (kind !== "repeat") writeAtomically(join(root, instance), MANIFEST_FILE, utf8(draft.bytes, "the draft"));
      writeAtomically(dirname(path), basename(path), `${JSON.stringify({ format: SIGNATURES_FORMAT, statement_sha256: draft.sha256, signatures: merged })}\n`);
      return merged;
    }),
  );
}

/**
 * Checks the draft as `verify` does, shows it, asks `ja` per changed group (and for the first `seq`), then signs it once
 * per key and checks the signature for every scope that took the key before anything is written (16.16 4f-1d). A draft
 * after `409 sealed-head-moved` passes the same checks against the own pins; a fork is the alarm, nothing signed (S5 of
 * 4f-1c).
 */
async function sign(args: string[], io: CommandIo, sshSign: SignBytes): Promise<number> {
  const options = { ...JSON_FLAG, file: { type: "string" }, instance: { type: "string" }, key: { type: "string" }, signatures: { type: "string" }, expect: { type: "string" }, "pin-dir": { type: "string" }, "ssh-keygen": { type: "string" } } as const;
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options });
  if (io.env.SSH_CONNECTION !== undefined || io.env.SSH_CLIENT !== undefined) throw new CommandError("sealed-op-forwarded-agent", "this runs in an SSH session; sign on the signer's own machine, never through a forwarded agent");
  if (positionals.length > 0 || values.file === undefined || values.key === undefined) throw new CommandUsageError("sealed manifest sign needs --file <draft>, --instance <name> and --key <file.pub>");
  const instance = instanceOf(values.instance);
  const file = resolve(io.cwd, values.file);
  const root = pinRoot(io, values["pin-dir"]);
  const expect = values.expect === undefined ? null : readManifestExpect(resolve(io.cwd, values.expect), instance);
  let draft: CheckedDraft;
  try {
    const bytes = readBounded(file, "draft", MAX_MANIFEST_BYTES);
    if (bytes === null) throw new ManifestAlarm("sealed-statement-invalid", `the draft holds more than ${String(MAX_MANIFEST_BYTES)} bytes`);
    draft = checkDraft(bytes, instance, root, expect);
  } catch (error) {
    if (error instanceof ManifestAlarm) return alarmOut(io, values.json, error);
    throw error;
  }
  const taken = takers(io, { key: values.key, sshKeygen: values["ssh-keygen"], root, instance }, draft.manifest);
  const first = taken[0];
  if (first === undefined) throw new Error("sealed: takers returned no scope");
  const future = notInFuture(draft.manifest.at, new Date());
  if (!future.ok) throw new CommandError(future.code, "the draft's at lies in the future of this clock; nothing signed");
  const key = first.start.publicKey;
  const path = resolve(io.cwd, values.signatures ?? join(dirname(file), `${basename(file, ".json")}.signatures.json`));
  // R7 of the review of 4f-1d-2: a signatures file that cannot take this run's entries is refused before anything is asked.
  mergeSignatures(path, draft.sha256, key, taken.map((entry) => ({ scope: entry.scope, signature: "" })));
  showChecked(io, draft);
  io.stderr(`signing for ${taken.map((entry) => quoted(entry.scope)).join(", ")}\n`);
  await confirmShown(io, draft);
  const signature = await sshSign(first.start.keygen, first.start.keyFile, NAMESPACE, draft.bytes, io);
  const entries = await checkedSignature(taken, instance, holderKeysOf(root, instance), draft.bytes, signature);
  let merged: Entry[];
  try {
    merged = keep(root, instance, draft, path, key, entries);
  } catch (error) {
    // R3 of the review of 4f-1d-2: the seq rule read again under the lock raises the same alarm as before it.
    if (error instanceof ManifestAlarm) return alarmOut(io, values.json, error);
    throw error;
  }
  // S5 of the security review of 4f-1d-2: only the entries checked here are counted; those of other signers are named apart.
  const unchecked = merged.filter((old) => !entries.some((entry) => entry.scope === old.scope)).map((old) => old.scope);
  emit(io, values.json, { instance, seq: draft.manifest.seq, statement_sha256: draft.sha256, scopes: entries.map((entry) => entry.scope), signatures: path, count: entries.length, not_checked_here: unchecked, expected: draft.expected }, () => {
    const others = unchecked.length === 0 ? "" : `; also in the file, not checked here: ${unchecked.map(quoted).join(", ")}`;
    io.stderr(`signed seq ${String(draft.manifest.seq)} for ${entries.map((entry) => quoted(entry.scope)).join(", ")}; ${String(entries.length)} signature(s) checked here in ${path}${others}. On the host: groundnote sealed manifest submit <draft> --signatures <file>\n`);
  });
  return EXIT.ok;
}

type Subcommand = (args: string[], io: CommandIo, ops: () => OpsCall, sshSign: SignBytes) => Promise<number>;

const SUBCOMMANDS: Readonly<Record<string, Subcommand>> = {
  draft,
  show,
  submit,
  verify: (args, io) => Promise.resolve(verify(args, io)),
  sign: (args, io, _ops, sshSign) => sign(args, io, sshSign),
};

/** `sshSign`: `sshSignWith` in the command, another function in a test that needs a wrong signature or counts them. */
export function sealedManifest(args: string[], io: CommandIo, ops: () => OpsCall, sshSign: SignBytes = sshSignWith): Promise<number> {
  const [name = "", ...rest] = args;
  const run = Object.hasOwn(SUBCOMMANDS, name) ? SUBCOMMANDS[name] : undefined;
  if (run === undefined) throw new CommandUsageError("sealed manifest needs draft, show, submit, verify or sign");
  return run(rest, io, ops, sshSign);
}
