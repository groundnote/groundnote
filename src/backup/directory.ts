import { randomUUID } from "node:crypto";
import { closeSync, createReadStream, createWriteStream, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { pipeline } from "node:stream/promises";

/** A refused backup run or probe (`409`), naming the reason. */
export class BackupRefused extends Error {
  constructor(
    readonly code: "backup-directory-invalid" | "export-directory-invalid",
    message: string,
  ) {
    super(message);
    this.name = "BackupRefused";
  }
}

/** Set with `GROUNDNOTE_REQUIRE_MOUNTED_DIRS=1`: true when nothing is mounted at the folder (`onRootDevice`). */
export type MountGuard = (path: string) => boolean;

function within(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * The real path of an existing directory of the service user that is neither the data dir, nor
 * inside it (architecture section 3: a missing mount must not turn into a local directory), nor
 * around it: no plaintext ever enters a backup folder (docs/redaction.md 8), and the work folders
 * of run, probe and verify lie in the data dir.
 * `private`: mode must be exactly 0700 (`backup.directory`, 11.1); else it must not be writable by
 * group or others unless sticky, so nobody else can swap the subdirectories written into it.
 */
export function checkedDirectory(
  path: string,
  dataDir: string,
  code: BackupRefused["code"],
  options: { private: boolean; mountGuard?: MountGuard },
): string {
  let real: string;
  try {
    real = realpathSync(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") throw new BackupRefused(code, `${path} does not exist`);
    throw error;
  }
  const stat = statSync(real);
  if (!stat.isDirectory()) throw new BackupRefused(code, `${real} is not a directory`);
  if (stat.uid !== process.getuid?.()) throw new BackupRefused(code, `${real} is not owned by the service user`);
  if (options.private && (stat.mode & 0o777) !== 0o700) {
    throw new BackupRefused(code, `${real} has mode ${(stat.mode & 0o777).toString(8)}, not 700 (chmod 700)`);
  }
  if (!options.private && (stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0) {
    throw new BackupRefused(code, `${real} is writable by group or others (chmod go-w, or set the sticky bit)`);
  }
  const data = realpathSync(dataDir);
  if (within(real, data)) throw new BackupRefused(code, `${real} lies inside the data dir`);
  if (within(data, real)) throw new BackupRefused(code, `the data dir ${data} lies inside ${real}`);
  if (options.mountGuard?.(real) === true) {
    throw new BackupRefused(code, `${real} lies on the same device as /: mount a volume there, or the files are gone with the container`);
  }
  return real;
}

/**
 * `<parent>/<name>` as a private directory: created 0700 if missing; an existing one must be a real
 * directory (no symlink) of the service user with mode exactly 0700, so a name another user placed
 * first in a shared (sticky) parent is refused, not written into.
 */
export function privateSubdirectory(parent: string, name: string, code: BackupRefused["code"]): string {
  const path = join(parent, name);
  mkdirSync(path, { mode: 0o700, recursive: true });
  const stat = lstatSync(path);
  if (!stat.isDirectory()) throw new BackupRefused(code, `${path} is not a directory`);
  if (stat.uid !== process.getuid?.()) throw new BackupRefused(code, `${path} is not owned by the service user`);
  if ((stat.mode & 0o7777) !== 0o700) throw new BackupRefused(code, `${path} has mode ${(stat.mode & 0o7777).toString(8)}, not 700 (chmod 700)`);
  return path;
}

/**
 * A folder as a run found it. Node has no `unlinkat`, so a name in the folder is only as good as the folder still being this
 * one: whoever may rename entries next to it can swap it for a link once the check at the start lies behind.
 */
export interface PinnedDirectory {
  path: string;
  dev: bigint;
  ino: bigint;
  code: BackupRefused["code"];
}

/** Pins a real directory of the service user; a link or a foreign folder is refused, a missing one is the `ENOENT` of `lstat`. */
export function pinDirectory(path: string, code: BackupRefused["code"]): PinnedDirectory {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory()) throw new BackupRefused(code, `${path} is not a directory`);
  if (Number(stat.uid) !== process.getuid?.()) throw new BackupRefused(code, `${path} is not owned by the service user`);
  return { path, dev: stat.dev, ino: stat.ino, code };
}

/** True while the name leads to the pinned folder; asked right before every delete and rename in it. */
export function stillPinned(pin: PinnedDirectory): boolean {
  const stat = lstatSync(pin.path, { bigint: true, throwIfNoEntry: false });
  return stat?.isDirectory() === true && stat.dev === pin.dev && stat.ino === pin.ino;
}

export function requirePinned(pin: PinnedDirectory): void {
  if (!stillPinned(pin)) throw new BackupRefused(pin.code, `${pin.path} changed during the run`);
}

/** A rename of a finished temporary file over `target`, both names in the pinned folder and nowhere else; the directory is synced. */
export function publishFile(pin: PinnedDirectory, partial: string, target: string): void {
  if (dirname(partial) !== pin.path || dirname(target) !== pin.path) throw new BackupRefused(pin.code, `${partial} and ${target} are not both in ${pin.path}`);
  requirePinned(pin);
  renameSync(partial, target);
  fsyncPath(dirname(target));
}

/** Removes a temporary file of this run; a swapped folder keeps it, and doctor's `stale-temp` names what stays. */
export function removeInside(pin: PinnedDirectory, path: string): void {
  if (stillPinned(pin)) rmSync(path, { force: true });
}

export function fsyncPath(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The temporary name next to `target` while it is written: `.<file>.tmp-<uuid>`, which doctor's `stale-temp` recognizes (cli.md §6). */
export function tempPath(target: string): string {
  return join(dirname(target), `.${basename(target)}.tmp-${randomUUID()}`);
}

/**
 * Writes `content` to `tempPath(target)` (`wx`, 0600), syncs it and hard-links it to `target`:
 * an existing target is never overwritten, also not by a race (`EEXIST`).
 */
export function writeNew(target: string, content: Buffer): void {
  const partial = tempPath(target);
  const fd = openSync(partial, "wx", 0o600);
  try {
    try {
      writeSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(partial, target);
    fsyncPath(dirname(target));
  } finally {
    rmSync(partial, { force: true });
  }
}

/** The bytes of a private file at `target` (`wx`, 0600), on disk when this resolves. Never reads `target` back. */
export async function writeFrom(source: string, target: string): Promise<void> {
  await pipeline(createReadStream(source), createWriteStream(target, { flags: "wx", mode: 0o600, flush: true }));
}

/** Writes `content` to `tempPath(target)` (`wx`, 0600), syncs it and renames it over `target`, all in the pinned folder. */
export function replaceFile(pin: PinnedDirectory, target: string, content: Buffer): void {
  requirePinned(pin);
  const partial = tempPath(target);
  const fd = openSync(partial, "wx", 0o600);
  try {
    try {
      writeSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    publishFile(pin, partial, target);
  } finally {
    removeInside(pin, partial);
  }
}
