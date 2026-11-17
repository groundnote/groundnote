import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

/**
 * A file read up to `max` bytes and one more, never whole (S4 of the review of 4f-1d-1): null when it holds more than
 * `max`. An error of opening or reading is thrown as it is; the caller names the file in its own words.
 */
export function readBounded(path: string, max: number): Buffer | null {
  const fd = openSync(path, "r");
  try {
    return readFd(fd, max);
  } finally {
    closeSync(fd);
  }
}

/**
 * As `readBounded`, but only a regular file reached without a symlink: `O_NOFOLLOW`, so a link to another file (a private
 * key) is never opened, and `O_NONBLOCK`, so a FIFO does not hang the open and is refused by `fstat` as no regular file
 * (S2 of the security review of 4f-1e-2b-2, as `readManifestExpect` reads `--expect`). Throws `NotRegularFile` for both.
 */
export function readRegularBounded(path: string, max: number): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ELOOP") throw new NotRegularFile(`${path} is a symlink`);
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new NotRegularFile(`${path} is no regular file`);
    return readFd(fd, max);
  } finally {
    closeSync(fd);
  }
}

export class NotRegularFile extends Error {
  override readonly name = "NotRegularFile";
}

/** An open file read up to `max` bytes and one more: null when it holds more than `max`. */
export function readFd(fd: number, max: number): Buffer | null {
  const buffer = Buffer.alloc(max + 1);
  let filled = 0;
  let read = 1;
  while (read > 0 && filled < buffer.length) {
    read = readSync(fd, buffer, filled, buffer.length - filled, null);
    filled += read;
  }
  return filled > max ? null : buffer.subarray(0, filled);
}
