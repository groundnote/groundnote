import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, linkSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";

/**
 * The one writer of small local files of the sealed store (pin store, the signer tool's state of 4c, the channel's TLS
 * key): a temporary file with a unique name created exclusively (0600), synced, moved into place and the directory
 * synced, so a crash leaves the old file or the new one, never a part. Shared since the 4d-1 review (R4).
 */

/** The target exists and the write was `exclusive`. */
export class FileExists extends Error {}

/** The lock file exists: another writer runs, or one crashed. */
export class FileLockBusy extends Error {
  constructor(readonly lock: string) {
    super(`${lock} exists`);
  }
}

function errnoOf(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

function syncDirectory(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** One `write(2)`: the bytes it wrote, which may be fewer than asked. */
export type WritePort = (fd: number, bytes: Uint8Array, offset: number, length: number) => number;

const writeBytes: WritePort = (fd, bytes, offset, length) => writeSync(fd, bytes, offset, length);

/**
 * Writes all of `text` to `fd`: `writeSync` may write fewer bytes than asked (a full disk, a signal), so it loops until
 * the end and throws where a call makes no progress, instead of syncing a cut line (S5 of the 4i-1 review). The copy
 * of the bytes is zeroed after the write, also when it throws (S6).
 */
export function writeAll(fd: number, text: string, write: WritePort = writeBytes): void {
  const bytes = Buffer.from(text, "utf8");
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const written = write(fd, bytes, offset, bytes.length - offset);
      if (written <= 0) throw new Error(`a write made no progress after ${String(offset)} of ${String(bytes.length)} bytes`);
      offset += written;
    }
  } finally {
    bytes.fill(0);
  }
}

/** Writes `content` to `dir/name`; with `exclusive` an existing target stays and `FileExists` is thrown. */
export function writeAtomically(dir: string, name: string, content: string, options: { exclusive?: boolean } = {}): void {
  const tmp = join(dir, `.${name}.${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeAll(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (options.exclusive === true) {
    // `link` refuses an existing target, so a file written meanwhile is never replaced.
    try {
      linkSync(tmp, join(dir, name));
    } catch (error) {
      if (errnoOf(error) === "EEXIST") throw new FileExists(`${join(dir, name)} exists`);
      throw error;
    } finally {
      rmSync(tmp, { force: true });
    }
  } else {
    renameSync(tmp, join(dir, name));
  }
  syncDirectory(dir);
}

/** Runs `run` while `dir/<name>.lock` exists, created exclusively; another holder of the lock gets `FileLockBusy`. */
export function withLock<T>(dir: string, name: string, run: () => T): T {
  const lock = join(dir, `${name}.lock`);
  let fd: number;
  try {
    fd = openSync(lock, "wx", 0o600);
  } catch (error) {
    if (errnoOf(error) === "EEXIST") throw new FileLockBusy(lock);
    throw error;
  }
  try {
    return run();
  } finally {
    closeSync(fd);
    rmSync(lock, { force: true });
  }
}

/** Appends `line` and a newline to `dir/name` (0600 when new) and syncs it and the directory, which a new file enters. */
export function appendSynced(dir: string, name: string, line: string): void {
  const fd = openSync(join(dir, name), "a", 0o600);
  try {
    writeAll(fd, `${line}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncDirectory(dir);
}
