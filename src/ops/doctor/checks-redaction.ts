import { hasAgeHeader, SQLITE_MAGIC } from "../../keys/age.js";
import type { CheckId, Finding, RedactionFacts } from "../schemas.js";
import { fail, NO_HOST, octal, ok, skip, warn, type FileFacts } from "./checks.js";
import { shownCode, UNEXPECTED } from "./service-checks.js";

/**
 * The pure redaction and key checks of `groundnote doctor` (docs/redaction.md section 11, cli.md §6): typed
 * facts in, one finding out, no I/O. Doctor never opens a SQLite file, so the scope facts come from
 * `GET /ops/status`; the facts of the host are gathered in `gather.ts`.
 */

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const NOT_ASKED = "the service did not answer; the service owns these facts";
const OLDER_SERVICE = "the service does not report these facts (an older version)";
const LOCK_REMEDY = "groundnote status names the lock reason; remove the cause or restore the scope (docs/backup.md)";
const SHOWN_AT_MOST = 3;

const listed = (problems: readonly string[]): string =>
  problems.slice(0, SHOWN_AT_MOST).join("; ") + (problems.length > SHOWN_AT_MOST ? ` and ${String(problems.length - SHOWN_AT_MOST)} more` : "");

const shown = (pattern: RegExp, text: string): string => (pattern.test(text) ? text : UNEXPECTED);
const shownName = (text: string): string => shown(/^[A-Za-z0-9_./-]{1,128}$/, text);
const shownTarget = (text: string): string => shown(/^(rule|source|entity|link)\/[\x21-\x7e]{1,256}$/, text);
const shownOwner = (text: string): string => shown(/^@?[a-z0-9-]{1,64}$/, text);

/** A scope the service knows; `redaction` is absent when it is locked or the service is older. */
export interface RedactionScope {
  scope: string;
  lockReason: string | null;
  redaction: RedactionFacts | undefined;
}

interface ScopeFacts {
  host: boolean;
  /** `null`: the service did not answer. */
  scopes: readonly RedactionScope[] | null;
}

type Reported = RedactionScope & { redaction: RedactionFacts };

/** The common head of the service checks: no host and no answer skip, a locked scope fails with its reason. */
function reported(id: CheckId, input: ScopeFacts): Finding | Reported[] {
  if (!input.host) return skip(id, NO_HOST);
  if (input.scopes === null) return skip(id, NOT_ASKED);
  const locked = input.scopes.filter((s) => s.lockReason !== null);
  if (locked.length > 0) return fail(id, listed(locked.map((s) => `${s.scope}: locked (${shownCode(s.lockReason ?? "")})`)), LOCK_REMEDY);
  const answered = input.scopes.filter((s): s is Reported => s.redaction !== undefined);
  return answered.length === input.scopes.length ? answered : skip(id, OLDER_SERVICE);
}

/** `secure-delete`: the live pragmas of every handle and the FTS5 option of every table. */
export function checkSecureDelete(input: ScopeFacts & { handles: readonly { file: string; secure_delete: number; temp_store: number }[] | null | undefined }): Finding {
  const scopes = reported("secure-delete", input);
  if (!Array.isArray(scopes)) return scopes;
  if (input.handles === null || input.handles === undefined) return skip("secure-delete", OLDER_SERVICE);
  const problems = [
    ...input.handles.filter((h) => h.secure_delete !== 1 || h.temp_store !== 2).map((h) => `${shownName(h.file)}: secure_delete = ${String(h.secure_delete)}, temp_store = ${String(h.temp_store)}`),
    ...scopes.flatMap((s) => s.redaction.fts_secure_delete_missing.map((table) => `${s.scope}: ${shownName(table)} without the option secure-delete`)),
  ];
  if (problems.length > 0) return fail("secure-delete", listed(problems), "run the same version of CLI and service and restart the service; an FTS5 table without the option needs migration 0006");
  return ok("secure-delete", `${String(input.handles.length)} handles with secure_delete and temp_store memory, FTS5 option set`);
}

/** `redaction-journal`: after the open, each journal entry has its tombstone in the file and the other way round. */
export function checkRedactionJournal(input: ScopeFacts): Finding {
  const scopes = reported("redaction-journal", input);
  if (!Array.isArray(scopes)) return scopes;
  const problems = scopes.flatMap((s) => {
    const journal = s.redaction.journal_only.length;
    const file = s.redaction.file_only.length;
    return journal + file === 0 ? [] : [`${s.scope}: ${String(journal)} entries only in the journal, ${String(file)} tombstones only in the file`];
  });
  if (problems.length > 0) return fail("redaction-journal", listed(problems), "restart the service, its open replays both sides; if this stays, read docs/backup.md (journal) before any restore");
  const total = scopes.reduce((n, s) => n + s.redaction.tombstones, 0);
  return ok("redaction-journal", `${String(total)} tombstones agree with the journal`);
}

const RESEED = "reseed the replica: stop Litestream, delete the scope's prefix, groundnote backup reseeded --scope <scope>, start Litestream (docs/backup.md)";
const FOREIGN_RETRY = "the service clears them when the scope opens and every minute; end what holds that file open, or lift its lock (docs/redaction.md 4.4)";
const PURGE_RETRY = "the service retries; end what holds the file open (a long reader or a Litestream process), then restart the service if it stays";
const EXPORT_AWAY = "bring the export volume back: its archives hold what was removed, and the retry finishes the purge after it deleted them";
const STRAYS = "check them by hand and delete them: a renamed archive can hold what a redaction removed, and the retry then ends the purge (docs/redaction.md 4.4)";

/** `redaction-purge`: no tombstone left in `journaled`, `pending` or `litestream`. */
export function checkRedactionPurge(input: ScopeFacts & { now: Date; exportAway?: string | undefined }): Finding {
  const scopes = reported("redaction-purge", input);
  if (!Array.isArray(scopes)) return scopes;
  const old: string[] = [];
  const young: string[] = [];
  const litestream: string[] = [];
  const foreign: string[] = [];
  const strays: string[] = [];
  for (const { scope, redaction } of scopes) {
    if (redaction.tombstones > 0 && redaction.export_strays > 0) strays.push(`${scope}: ${String(redaction.export_strays)} files in the export folder named like an archive`);
    const waiting = redaction.oldest_foreign_scrub_at === null ? 0 : input.now.getTime() - Date.parse(redaction.oldest_foreign_scrub_at);
    if (waiting > HOUR_MS) foreign.push(`${scope}: search terms of another scope's redaction wait for over 1 h`);
    const open = redaction.states.journaled + redaction.states.pending;
    if (open > 0) {
      const at = redaction.oldest_open_at === null ? Number.NaN : Date.parse(redaction.oldest_open_at);
      const age = input.now.getTime() - at;
      if (Number.isNaN(age) || age > HOUR_MS) old.push(`${scope}: ${String(open)} purges open for over 1 h`);
      else young.push(`${scope}: ${String(open)} purges open`);
    }
    const replica = redaction.states.litestream;
    if (replica > 0) litestream.push(`${scope}: ${String(replica)} tombstones wait for the reseed`);
  }
  const byHand = strays.length > 0 ? [STRAYS] : [];
  const held = old.length + young.length > 0 && input.exportAway !== undefined;
  const retry = held ? `${EXPORT_AWAY}; ${PURGE_RETRY}` : PURGE_RETRY;
  const away = held ? [`export folder ${input.exportAway ?? ""} is missing or not mounted`] : [];
  if (old.length > 0) return fail("redaction-purge", listed([...old, ...young, ...away, ...strays, ...litestream, ...foreign]), [retry, ...byHand].join("; "));
  const remedy = [...(young.length > 0 ? [retry] : []), ...byHand, ...(litestream.length > 0 ? [RESEED] : []), ...(foreign.length > 0 ? [FOREIGN_RETRY] : [])];
  if (remedy.length > 0) return warn("redaction-purge", listed([...young, ...away, ...strays, ...litestream, ...foreign]), remedy.join("; "));
  return ok("redaction-purge", "every purge finished");
}

/** `redaction-complete`: no covered row with other values and no index row of a redacted target; named by target and table, never by content. */
export function checkRedactionComplete(input: ScopeFacts): Finding {
  const scopes = reported("redaction-complete", input);
  if (!Array.isArray(scopes)) return scopes;
  const problems = scopes.flatMap((s) => s.redaction.residue.map((r) => `${s.scope}: ${shownTarget(r.target)} in ${shownName(r.where)}`));
  if (problems.length > 0) return fail("redaction-complete", listed(problems), "treat the scope file as not erased: pass no copy on, restart the service so the replay runs, and restore from a copy if the residue stays (docs/backup.md)");
  return ok("redaction-complete", "every row covered by a tombstone holds its redacted values, no index names a redacted target");
}

const FOLLOW_UP_MS = 15 * MINUTE_MS;

/** `redaction-backup` (docs/redaction.md 7.1): the newest copy holds the newest tombstone; derived from two times, so a later good run clears it. */
export function checkRedactionBackup(input: {
  host: boolean;
  now: Date;
  kind: "copy" | "litestream" | undefined;
  scopes: readonly { scope: string; newestRedactionAt: string | null | undefined; lastBackupAt: string | null }[] | null;
}): Finding {
  if (!input.host) return skip("redaction-backup", NO_HOST);
  if (input.kind === "litestream") return skip("redaction-backup", "litestream: reported by redaction-purge");
  if (input.scopes === null) return skip("redaction-backup", NOT_ASKED);
  if (input.scopes.some((s) => s.newestRedactionAt === undefined)) return skip("redaction-backup", OLDER_SERVICE);
  const old: string[] = [];
  const young: string[] = [];
  for (const s of input.scopes) {
    if (s.newestRedactionAt === null || s.newestRedactionAt === undefined) continue;
    const redacted = Date.parse(s.newestRedactionAt);
    if (s.lastBackupAt !== null && Date.parse(s.lastBackupAt) >= redacted) continue;
    const age = input.now.getTime() - redacted;
    const text = `${s.scope}: the newest copy is older than the redaction of ${s.newestRedactionAt}`;
    if (age > FOLLOW_UP_MS) old.push(text);
    else young.push(text);
  }
  const remedy = "run groundnote backup run: until a run succeeds, the newest copy still holds the erased content";
  if (old.length > 0) return fail("redaction-backup", listed([...old, ...young]), remedy);
  if (young.length > 0) return warn("redaction-backup", listed(young), `the follow-up run should end within minutes; if not, ${remedy}`);
  return ok("redaction-backup", "every copy is newer than the scope's newest redaction");
}

const MOUNT_REMEDY = "mount a volume on the folder (docker run -v): files on the container's own layer are gone with the container, and keys with them";

const KEY_DIR_MODES: Readonly<Partial<Record<FileFacts["kind"], readonly number[]>>> = { dir: [0o700, 0o500], file: [0o600, 0o400] };

function keyEntryProblem(entry: FileFacts, euid: number): string | undefined {
  if (entry.uid !== euid) return `${entry.path} is owned by uid ${String(entry.uid)}`;
  const modes = KEY_DIR_MODES[entry.kind];
  if (modes === undefined) return `${entry.path} is a ${entry.kind}`;
  if (!modes.includes(entry.mode)) return `${entry.path} has mode ${octal(entry.mode)}`;
  return undefined;
}

/** `key-dir`: set, absolute, no symlink, this user's, private, and apart from what it protects. Names paths only, never a file's content. */
export function checkKeyDirectory(input: { host: boolean; euid: number; value: string | undefined; stat: FileFacts | null; entries: readonly FileFacts[]; overlap: string | null; unmounted: boolean }): Finding {
  if (!input.host) return skip("key-dir", NO_HOST);
  const { value, stat } = input;
  const remedy = "GROUNDNOTE_KEY_DIR: an absolute path outside the data, backup and export folders, directories 0700, files 0600, this user's; groundnote key create makes it";
  if (value === undefined) return fail("key-dir", "GROUNDNOTE_KEY_DIR is not set", remedy);
  if (!value.startsWith("/")) return fail("key-dir", `GROUNDNOTE_KEY_DIR ${value} is not absolute`, remedy);
  if (stat === null) return fail("key-dir", `${value} does not exist`, remedy);
  if (stat.kind === "symlink") return fail("key-dir", `${value} is a symlink`, remedy);
  if (input.overlap !== null) return fail("key-dir", `${value} overlaps ${input.overlap}`, remedy);
  if (input.unmounted) return fail("key-dir", `${value} lies on the same device as /: nothing is mounted there`, MOUNT_REMEDY);
  const problems = [stat, ...input.entries].map((entry) => keyEntryProblem(entry, input.euid)).filter((p) => p !== undefined);
  if (stat.kind !== "dir") problems.unshift(`${value} is not a directory`);
  if (problems.length > 0) return fail("key-dir", listed(problems), remedy);
  return ok("key-dir", `${value} is private and apart from the data, backup and export folders`);
}

/** What the identity file of a registered key says. */
export type IdentityState = "ok" | "missing" | "unparsable" | "mismatched" | "no-key-dir";

export interface ScopeKeyFact {
  scope: string;
  keyId: string;
  createdAt: string;
  rotatedAt: string | null;
  discardedAt: string | null;
  rotationRequested: boolean;
  identity: IdentityState;
}

const IDENTITY_TEXT: Readonly<Record<Exclude<IdentityState, "ok">, string>> = {
  missing: "is missing",
  unparsable: "holds no age identity",
  mismatched: "yields another recipient",
  "no-key-dir": "cannot be checked without GROUNDNOTE_KEY_DIR",
};

const ownerFlag = (owner: string): string => (owner.startsWith("@") ? "--instance" : `--scope ${owner}`);

function keyProblems(input: { now: Date; rotationDays: number; owners: readonly string[]; keys: readonly ScopeKeyFact[] }): { text: string; remedy: string }[] {
  const problems: { text: string; remedy: string }[] = [];
  for (const owner of input.owners) {
    const current = input.keys.find((k) => k.scope === owner && k.rotatedAt === null);
    if (current === undefined) {
      problems.push({ text: `${shownOwner(owner)}: no current key`, remedy: `groundnote key create ${ownerFlag(owner)}` });
      continue;
    }
    const days = (input.now.getTime() - Date.parse(current.createdAt)) / DAY_MS;
    if (days > input.rotationDays) {
      problems.push({ text: `${shownOwner(owner)}: key ${shownCode(current.keyId)} is ${days.toFixed(0)} days old (limit ${String(input.rotationDays)})`, remedy: `groundnote key rotate ${ownerFlag(owner)}` });
    }
  }
  for (const key of input.keys) {
    if (key.discardedAt !== null || key.identity === "ok") continue;
    problems.push({
      text: `${shownOwner(key.scope)}: identity file of ${shownCode(key.keyId)} ${IDENTITY_TEXT[key.identity]}`,
      remedy: "put the identity from the vault back into GROUNDNOTE_KEY_DIR (copies under this key cannot be read without it)",
    });
  }
  return problems;
}

function keyNotices(input: { now: Date; retentionDays: number | null; keys: readonly ScopeKeyFact[] }): { text: string; remedy: string }[] {
  return input.keys.flatMap((key) => {
    const owner = shownOwner(key.scope);
    const id = shownCode(key.keyId);
    if (key.discardedAt !== null) {
      const stillThere = key.identity === "ok" || key.identity === "mismatched" || key.identity === "unparsable";
      return stillThere ? [{ text: `${owner}: the identity file of the discarded key ${id} still exists`, remedy: "delete the file and its vault copy: old copies stay readable until then" }] : [];
    }
    const notices: { text: string; remedy: string }[] = [];
    if (key.rotationRequested) notices.push({ text: `${owner}: a redaction asked for the rotation of ${id}`, remedy: `groundnote key rotate ${ownerFlag(key.scope)}, then backup run, backup probe and key discard (docs/backup.md)` });
    if (key.rotatedAt !== null && input.retentionDays !== null && input.now.getTime() - Date.parse(key.rotatedAt) > input.retentionDays * DAY_MS) {
      notices.push({ text: `${owner}: the rotated key ${id} may be discarded`, remedy: `groundnote key discard ${ownerFlag(key.scope)} --key ${id} --confirm ${id}` });
    }
    return notices;
  });
}

/** `scope-keys`: every created scope and the instance have a current key with a good identity file, younger than `keys.rotation_days`. */
export function checkScopeKeys(input: {
  host: boolean;
  now: Date;
  rotationDays: number;
  retentionDays: number | null;
  owners: readonly string[] | null;
  keys: readonly ScopeKeyFact[] | null | undefined;
}): Finding {
  if (!input.host) return skip("scope-keys", NO_HOST);
  if (input.owners === null || input.keys === null) return skip("scope-keys", NOT_ASKED);
  if (input.keys === undefined) return skip("scope-keys", OLDER_SERVICE);
  const facts = { ...input, owners: input.owners, keys: input.keys };
  const problems = keyProblems(facts);
  const notices = keyNotices(facts);
  const remedies = (items: readonly { remedy: string }[]): string => [...new Set(items.map((i) => i.remedy))].join("; ");
  const texts = (items: readonly { text: string }[]): string => listed(items.map((i) => i.text));
  if (problems.length > 0) return fail("scope-keys", texts([...problems, ...notices]), remedies(problems));
  if (notices.length > 0) return warn("scope-keys", texts(notices), remedies(notices));
  return ok("scope-keys", `${String(input.owners.length)} owners have a current key with its identity, younger than ${String(input.rotationDays)} days`);
}

/** One entry below `backup.directory` or `backup.export_directory`, with the first bytes of a regular file. */
export type BackupFile = FileFacts & { where: "backup" | "export"; head: Buffer | null };

const ENCRYPTED_NAME = /\.(sqlite|tar\.gz)\.age$/;
const COPY_REMEDY = "run groundnote backup run, then delete this file by hand: a run writes the .age copy but never removes plaintext (under a .age name, where the run fails, move it away first; restic or Litestream keep older plaintext until their retention ends)";
const ARCHIVE_REMEDY = "a plaintext .tar.gz from before the encryption: delete it and its .sha256 once a .tar.gz.age of the scope exists (groundnote backup nightly writes it); until then it is outside every key and a redaction cannot reach it";
const IDENTITY_REMEDY = "an identity does not belong here: move it under GROUNDNOTE_KEY_DIR and rotate that key (groundnote key rotate), it has travelled with the copies";
const MODE_REMEDY = "chmod 700 backup.directory and its folders, chmod 600 the files in them";
const UNREADABLE_REMEDY = "this file holds no age data or cannot be read: remove it and run groundnote backup run or groundnote backup nightly";

const startsWith = (head: Buffer, text: string): boolean => head.subarray(0, text.length).toString("latin1") === text;

function backupFileProblem(file: BackupFile): { text: string; remedy: string } | undefined {
  if (file.kind === "dir") {
    return file.where === "backup" && file.mode !== 0o700 ? { text: `${file.path} has mode ${octal(file.mode)}, not 0700`, remedy: MODE_REMEDY } : undefined;
  }
  if (file.kind !== "file") return { text: `${file.path} is a ${file.kind}`, remedy: UNREADABLE_REMEDY };
  if (file.head === null) return { text: `${file.path} cannot be read`, remedy: UNREADABLE_REMEDY };
  if (file.head.toString("latin1").includes("AGE-SECRET-KEY-1")) return { text: `${file.path} holds an age identity`, remedy: IDENTITY_REMEDY };
  if (startsWith(file.head, SQLITE_MAGIC)) return { text: `${file.path} is a plaintext SQLite file`, remedy: COPY_REMEDY };
  if (file.head[0] === 0x1f && file.head[1] === 0x8b) return { text: `${file.path} is a plaintext gzip archive`, remedy: ARCHIVE_REMEDY };
  if (ENCRYPTED_NAME.test(file.path) && !hasAgeHeader(file.head)) return { text: `${file.path} does not start with the age header`, remedy: UNREADABLE_REMEDY };
  if (file.where === "backup" && file.mode !== 0o600) return { text: `${file.path} has mode ${octal(file.mode)}, not 0600`, remedy: MODE_REMEDY };
  return undefined;
}

/** `backup-encrypted`: no plaintext copy or archive and no identity in the two folders, private copies, and a bucket encryption statement for Litestream. */
export function checkBackupEncrypted(input: {
  host: boolean;
  kind: "copy" | "litestream";
  bucketAttestedAt: string | null;
  directory: { path: string; stat: FileFacts | null } | null;
  files: readonly BackupFile[];
  /** With `GROUNDNOTE_REQUIRE_MOUNTED_DIRS=1`: the folders on the same device as `/`. */
  unmounted: readonly string[];
}): Finding {
  if (!input.host) return skip("backup-encrypted", NO_HOST);
  const problems = input.files.map(backupFileProblem).filter((p) => p !== undefined);
  const { directory } = input;
  if (input.kind === "copy" && directory !== null && directory.stat !== null) {
    if (directory.stat.kind !== "dir") problems.unshift({ text: `${directory.path} is not a directory`, remedy: MODE_REMEDY });
    else if (directory.stat.mode !== 0o700) problems.unshift({ text: `${directory.path} has mode ${octal(directory.stat.mode)}, not 0700`, remedy: MODE_REMEDY });
  }
  for (const path of input.unmounted) problems.push({ text: `${path} lies on the same device as /: nothing is mounted there`, remedy: MOUNT_REMEDY });
  const unattested = input.kind === "litestream" && input.bucketAttestedAt === null;
  if (unattested) problems.push({ text: "litestream without backup.bucket_encryption_attested_at", remedy: "turn on the bucket's encryption, check it and set backup.bucket_encryption_attested_at in groundnote.json" });
  if (problems.length > 0) return fail("backup-encrypted", listed(problems.map((p) => p.text)), [...new Set(problems.map((p) => p.remedy))].join("; "));
  if (input.kind === "litestream") {
    return warn("backup-encrypted", `litestream: bucket encryption attested on ${input.bucketAttestedAt ?? ""}, not verifiable from here`, "check the bucket's encryption again when you renew the attestation");
  }
  const copies = input.files.filter((f) => f.kind === "file" && ENCRYPTED_NAME.test(f.path)).length;
  return ok("backup-encrypted", `${String(copies)} copies and archives are age files, no plaintext and no identity in the backup folders`);
}

/**
 * `age-cli`: the service uses typage and needs no CLI, so a missing one is a `warn`. The operator's own
 * test of a copy and restoring `ops.sqlite` by hand do need one (docs/redaction.md section 8).
 */
export function checkAgeCli(input: { host: boolean; kind: "copy" | "litestream"; found: readonly string[] }): Finding {
  if (!input.host) return skip("age-cli", NO_HOST);
  if (input.kind === "litestream") return skip("age-cli", "litestream: no copy to decrypt by hand");
  if (input.found.length > 0) return ok("age-cli", `${input.found.join(" and ")} on PATH`);
  return warn(
    "age-cli",
    "neither age nor rage on PATH; the service works without them, decrypting a copy by hand and restoring ops.sqlite do not",
    "install age (brew install age, apt install age) on the host that restores (docs/backup.md)",
  );
}
