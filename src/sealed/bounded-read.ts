import { closeSync, openSync, readSync } from "node:fs";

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
