import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statfsSync, statSync, type Stats } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { nodeReportFs, type ReportFs } from "../../sealed/integrity-report.js";
import type { FileFacts } from "./checks.js";

/** Everything doctor reads from the host; injected so tests never depend on the machine they run on. */
export interface DoctorSystem {
  platform: NodeJS.Platform;
  euid: number;
  lstat(path: string): FileFacts | null;
  /** `stat` (follows links): the device of the file system and, for a device node, the device itself. */
  devices(path: string): { dev: number; rdev: number } | null;
  readdir(path: string): string[] | null;
  readText(path: string): string | null;
  realpath(path: string): string | null;
  statfs(path: string): { freeBytes: number; totalBytes: number } | null;
  /** SHA-256 (hex) of a regular file, read in chunks; null when it is missing, unreadable, a symlink or no regular file. */
  sha256(path: string): string | null;
  /** The first `bytes` bytes of a regular file; null when it is missing, unreadable, a symlink or no regular file. */
  readHead(path: string, bytes: number): Buffer | null;
  /** Whether `name` is an executable regular file in an absolute directory of `pathVar`; it only looks and runs nothing. */
  onPath(name: string, pathVar: string | undefined): boolean;
  /** A variable of this process's environment, for what only it can tell. */
  env(name: string): string | undefined;
  /** Runs a system program without a shell and with a short timeout; `status: null` if it is missing or could not run. */
  run(program: SystemProgram, args: readonly string[]): ProgramResult;
  /** Mount table and `report.json` for `sealed-integrity-report`, read as the service reads them. */
  integrity: ReportFs;
}

export type SystemProgram = "df" | "diskutil" | "fdesetup" | "zfs";

export interface ProgramResult {
  status: number | null;
  stdout: string;
}

/** Fixed absolute locations per program, never `PATH` of the caller: a planted `df` earlier in `PATH` must not run. */
const PROGRAM_PATHS: Readonly<Record<SystemProgram, readonly string[]>> = {
  df: ["/bin/df", "/usr/bin/df"],
  diskutil: ["/usr/sbin/diskutil"],
  fdesetup: ["/usr/bin/fdesetup"],
  zfs: ["/sbin/zfs", "/usr/sbin/zfs", "/usr/bin/zfs"],
};

/** The whole environment of a system program: no token and no other `GROUNDNOTE_*` reaches it. */
export const PROGRAM_ENV: Readonly<Record<string, string>> = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C" };

/** The first existing fixed location of `program`; `undefined` when it is not installed. */
export function programPath(program: SystemProgram, exists: (path: string) => boolean = existsSync): string | undefined {
  return PROGRAM_PATHS[program].find((path) => exists(path));
}

function kindOf(stat: Stats): FileFacts["kind"] {
  if (stat.isSymbolicLink()) return "symlink";
  if (stat.isDirectory()) return "dir";
  if (stat.isFile()) return "file";
  if (stat.isSocket()) return "socket";
  return "other";
}

function orNull<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

const RUN_TIMEOUT_MS = 10_000;
const HASH_CHUNK = 4 * 1024 * 1024;

/** Opened without following a symlink and without blocking on a FIFO; anything but a regular file is null. */
function sha256OfFile(path: string): string | null {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(HASH_CHUNK);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) return null;
    for (let read = readSync(fd, buffer); read > 0; read = readSync(fd, buffer)) hash.update(buffer.subarray(0, read));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

function headOfFile(path: string, bytes: number): Buffer | null {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) return null;
    const head = Buffer.alloc(bytes);
    return head.subarray(0, readSync(fd, head, 0, bytes, 0));
  } finally {
    closeSync(fd);
  }
}

function executableIn(dir: string, name: string): boolean {
  const path = join(dir, name);
  if (!statSync(path).isFile()) return false;
  accessSync(path, constants.X_OK);
  return true;
}

export const nodeSystem: DoctorSystem = {
  platform: process.platform,
  euid: process.geteuid?.() ?? -1,
  lstat: (path) =>
    orNull(() => {
      const stat = lstatSync(path);
      return { path, kind: kindOf(stat), mode: stat.mode & 0o7777, uid: stat.uid, size: stat.size, mtimeMs: stat.mtimeMs };
    }),
  devices: (path) =>
    orNull(() => {
      const stat = statSync(path);
      return { dev: stat.dev, rdev: stat.rdev };
    }),
  readdir: (path) => orNull(() => readdirSync(path)),
  readText: (path) => orNull(() => readFileSync(path, "utf8")),
  env: (name) => process.env[name],
  realpath: (path) => orNull(() => realpathSync(path)),
  statfs: (path) =>
    orNull(() => {
      const s = statfsSync(path);
      return { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
    }),
  sha256: (path) => orNull(() => sha256OfFile(path)),
  readHead: (path, bytes) => orNull(() => headOfFile(path, bytes)),
  onPath: (name, pathVar) => (pathVar ?? "").split(delimiter).some((dir) => isAbsolute(dir) && orNull(() => executableIn(dir, name)) === true),
  run: (program, args) => {
    const path = programPath(program);
    return path === undefined ? { status: null, stdout: "" } : runProgram(path, args);
  },
  integrity: nodeReportFs,
};

/** Runs `path` with `PROGRAM_ENV`; a spawn error (missing, not executable, timeout) is `status: null`, never a throw. */
export function runProgram(path: string, args: readonly string[], spawn: typeof spawnSync = spawnSync): ProgramResult {
  const result = spawn(path, args, { encoding: "utf8", timeout: RUN_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"], env: { ...PROGRAM_ENV } });
  if (result.error !== undefined || result.status === null) return { status: null, stdout: "" };
  return { status: result.status, stdout: typeof result.stdout === "string" ? result.stdout : "" };
}
