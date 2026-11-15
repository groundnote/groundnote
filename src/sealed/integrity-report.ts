import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { posix } from "node:path";
import type { Failure } from "./chain.js";
import { FUTURE_SKEW_MS } from "./chain.js";
import { IntegrityReport } from "./statements.js";

/**
 * The service's reader of the host's integrity report (docs/architecture.md §16.16, 4f-1b): `report.json` in
 * `sealed.integrity.report_dir`, written by the root-owned reporter on the host and read again at each request, never
 * cached. The mount check (S3) guards against a mistake in the setup, not against a service taken over, whose word the
 * served report is anyway. File system, mount table and clock come from the caller, so tests need no root and no Linux.
 */

export const REPORT_FILE = "report.json";
export const MAX_REPORT_BYTES = 64 * 1024;
/** S10: the reporter runs every 15 minutes, so a report older than three runs is stale. */
export const REPORT_MAX_AGE_MS = 45 * 60 * 1000;
export const MOUNTINFO = "/proc/self/mountinfo";

export type ReportMissingReason = "absent" | "stale" | "unreadable" | "writable";

export type ReportRead = { ok: true; report: IntegrityReport } | (Failure<"sealed-manifest-report-missing"> & { reason: ReportMissingReason });

/** `report.json` as one open descriptor saw it: owner and mode from `fstat`, and at most `limit + 1` bytes. */
export type ReportFile = { kind: "absent" } | { kind: "unreadable" } | { kind: "file"; uid: number; mode: number; bytes: Buffer };

export interface ReportFs {
  /** The mount table of this process (`/proc/self/mountinfo`); null when it cannot be read, as off Linux. */
  mountinfo(): string | null;
  /** Opens `path` without following a symlink; reads at most `limit + 1` bytes, so a larger file shows itself. */
  open(path: string, limit: number): ReportFile;
}

interface Mount {
  point: string;
  options: readonly string[];
}

/** The kernel writes space, tab, newline and backslash of a mount point as `\` and three octal digits. */
function unescapeMount(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

/** Mount point (field 5) and per-mount options (field 6) of each line of `mountinfo`. */
function mountsOf(text: string): Mount[] {
  return text.split("\n").flatMap((line) => {
    const fields = line.split(" ");
    const point = fields[4];
    const options = fields[5];
    return point === undefined || options === undefined ? [] : [{ point: unescapeMount(point), options: options.split(",") }];
  });
}

/**
 * S3: `dir` is a mount point whose topmost entry has the option `ro`, and nothing mounted inside it (a file mount over
 * `report.json` included) lacks it. Only the kernel's own table counts; a test of `access` with `W_OK` proves nothing.
 */
function readOnlyMount(dir: string, mountinfo: string | null): boolean {
  if (mountinfo === null) return false;
  const mounts = mountsOf(mountinfo);
  const own = mounts.findLast((mount) => mount.point === dir);
  if (own?.options.includes("ro") !== true) return false;
  return mounts.filter((mount) => mount.point.startsWith(`${dir}/`)).every((mount) => mount.options.includes("ro"));
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

function parseReport(bytes: Buffer): IntegrityReport | null {
  let value: unknown;
  try {
    value = JSON.parse(STRICT_UTF8.decode(bytes));
  } catch {
    return null;
  }
  const parsed = IntegrityReport.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function missing(reason: ReportMissingReason): ReportRead {
  return { ok: false, code: "sealed-manifest-report-missing", reason };
}

/**
 * The report in `dir`, or `sealed-manifest-report-missing` with its `reason`: `writable` when `dir` is no read-only mount
 * or `report.json` does not belong to uid 0 or is writable by group or others; `absent` without the file; `unreadable`
 * for anything but a regular file, more than 64 KiB, invalid UTF-8 or JSON, or another schema; `stale` when `at` is more
 * than 45 minutes old or more than 5 minutes ahead of `now`, the reason the holder gives its own look at `at` (S10).
 */
export function readIntegrityReport(dir: string, fs: ReportFs, now: Date): ReportRead {
  if (!readOnlyMount(dir, fs.mountinfo())) return missing("writable");
  const file = fs.open(posix.join(dir, REPORT_FILE), MAX_REPORT_BYTES);
  if (file.kind !== "file") return missing(file.kind);
  if (file.uid !== 0 || (file.mode & 0o022) !== 0) return missing("writable");
  if (file.bytes.length > MAX_REPORT_BYTES) return missing("unreadable");
  const report = parseReport(file.bytes);
  if (report === null) return missing("unreadable");
  const age = now.getTime() - Date.parse(report.at);
  if (!Number.isFinite(age) || age > REPORT_MAX_AGE_MS || -age > FUTURE_SKEW_MS) return missing("stale");
  return { ok: true, report };
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

/** Owner, mode and bytes from the one descriptor, so a file swapped after the open is never judged by another's owner. */
function readOpened(fd: number, limit: number): ReportFile {
  const stat = fstatSync(fd);
  if (!stat.isFile()) return { kind: "unreadable" };
  const buffer = Buffer.alloc(limit + 1);
  let length = 0;
  let read = -1;
  while (read !== 0 && length < buffer.length) {
    read = readSync(fd, buffer, length, buffer.length - length, null);
    length += read;
  }
  return { kind: "file", uid: stat.uid, mode: stat.mode & 0o7777, bytes: buffer.subarray(0, length) };
}

export const nodeReportFs: ReportFs = {
  mountinfo: () => {
    try {
      return readFileSync(MOUNTINFO, "utf8");
    } catch {
      return null;
    }
  },
  open: (path, limit) => {
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      return { kind: errorCode(error) === "ENOENT" ? "absent" : "unreadable" };
    }
    try {
      return readOpened(fd, limit);
    } catch {
      return { kind: "unreadable" };
    } finally {
      closeSync(fd);
    }
  },
};
