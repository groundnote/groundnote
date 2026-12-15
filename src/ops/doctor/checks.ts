import type { CheckId, Finding, FindingStatus } from "../schemas.js";

/**
 * The pure checks of `groundnote doctor` for files of the host (cli.md §6): typed facts in, one
 * finding out, no I/O. The gatherers (`gather.ts`, `at-rest.ts`) collect the facts.
 */

export const ok = (id: CheckId, message: string): Finding => ({ id, status: "ok", message, remedy: null });
export const warn = (id: CheckId, message: string, remedy: string): Finding => ({ id, status: "warn", message, remedy });
export const fail = (id: CheckId, message: string, remedy: string): Finding => ({ id, status: "fail", message, remedy });
export const skip = (id: CheckId, message: string): Finding => ({ id, status: "skip", message, remedy: null });

export const NO_HOST = "no Groundnote host here";

const RANK: Readonly<Record<FindingStatus, number>> = { skip: 0, ok: 1, warn: 2, fail: 3 };

/** The worst status of several (skip < ok < warn < fail); no status at all is `skip`. */
export function worst(statuses: readonly FindingStatus[]): FindingStatus {
  return statuses.reduce<FindingStatus>((a, b) => (RANK[b] > RANK[a] ? b : a), "skip");
}

/** What `lstat` says about one path; `null` for a missing path. */
export interface FileFacts {
  path: string;
  kind: "file" | "dir" | "socket" | "symlink" | "other";
  /** Permission bits (`mode & 0o7777`). */
  mode: number;
  uid: number;
  size: number;
  mtimeMs: number;
}

export const octal = (mode: number): string => `0${(mode & 0o7777).toString(8).padStart(3, "0")}`;

/** A parse result without the parsed value: doctor only needs to know whether and why it failed. */
export type Parsed = { ok: true } | { ok: false; message: string };

export interface ConfigFileInput {
  host: boolean;
  euid: number;
  config: { stat: FileFacts | null; path: string; parsed: Parsed };
  /** `cli.json` at its XDG path. */
  cliJson: { stat: FileFacts | null; path: string; parsed: Parsed; ambiguous: boolean };
}

function configProblem(input: ConfigFileInput): string | undefined {
  const { stat, path, parsed } = input.config;
  if (stat === null) return `${path} does not exist`;
  if (stat.kind !== "file") return `${path} is not a regular file`;
  if (stat.uid !== input.euid && stat.uid !== 0) return `${path} is owned by uid ${String(stat.uid)}, not by this user or root`;
  if ((stat.mode & 0o022) !== 0) return `${path} is writable by group or others (${octal(stat.mode)})`;
  if (!parsed.ok) return `${path}: ${parsed.message}`;
  return undefined;
}

function cliJsonProblem(input: ConfigFileInput): string | undefined {
  const { stat, path, parsed, ambiguous } = input.cliJson;
  if (stat === null) return undefined;
  if (stat.kind !== "file" || stat.uid !== input.euid || (stat.mode & 0o777) !== 0o600) {
    return `${path} must be a regular file of this user with mode 0600 (is ${stat.kind}, ${octal(stat.mode)})`;
  }
  if (!parsed.ok) return `${path}: ${parsed.message}`;
  if (ambiguous) return `${path} holds both token and api_access_jwt (credentials-ambiguous)`;
  return undefined;
}

/** `config-file`: `groundnote.json` on a host and `cli.json` if present. */
export function checkConfigFile(input: ConfigFileInput): Finding {
  if (!input.host && input.cliJson.stat === null) return skip("config-file", `${NO_HOST} and no ${input.cliJson.path}`);
  const problems = [input.host ? configProblem(input) : undefined, cliJsonProblem(input)].filter((p) => p !== undefined);
  if (problems.length > 0) {
    return fail("config-file", problems.join("; "), "fix the file: chmod go-w groundnote.json, chmod 600 cli.json, keep one api credential, and fix the reported keys");
  }
  const checked = [input.host ? input.config.path : undefined, input.cliJson.stat === null ? undefined : input.cliJson.path].filter((p) => p !== undefined);
  return ok("config-file", `${checked.join(" and ")} valid`);
}

/** Whether a Unix socket path does not fit `sun_path` on the platform (the service could not bind it). */
export type SocketPathTooLong = (path: string, platform: NodeJS.Platform) => boolean;

/**
 * `data-dir`: no symlink, owned by this user, mode exactly 0700, and room for `ops.sock` in `sun_path`
 * at the data dir's real path (the CLI connects there, startup.ts refuses the same).
 */
export function checkDataDir(input: {
  host: boolean;
  euid: number;
  path: string;
  /** `realpath` of `path`; `null` when it cannot be resolved. */
  realPath: string | null;
  stat: FileFacts | null;
  platform: NodeJS.Platform;
  socketPathTooLong: SocketPathTooLong;
}): Finding {
  if (!input.host) return skip("data-dir", NO_HOST);
  const { stat, path } = input;
  const remedy = `chown $(id -u) ${path} && chmod 700 ${path}; a symlink must be replaced by the real directory`;
  if (stat === null) return fail("data-dir", `${path} does not exist`, `create it: mkdir -m 700 ${path}`);
  if (stat.kind === "symlink") return fail("data-dir", `${path} is a symlink`, remedy);
  if (stat.kind !== "dir") return fail("data-dir", `${path} is not a directory`, remedy);
  if (stat.uid !== input.euid) return fail("data-dir", `${path} is owned by uid ${String(stat.uid)}`, remedy);
  if ((stat.mode & 0o7777) !== 0o700) return fail("data-dir", `${path} has mode ${octal(stat.mode)}, not 0700`, remedy);
  const socket = `${input.realPath ?? path}/ops.sock`;
  if (input.socketPathTooLong(socket, input.platform)) {
    return fail("data-dir", `${socket} is longer than a Unix socket path may be on ${input.platform}`, "choose a shorter GROUNDNOTE_DATA_DIR");
  }
  return ok("data-dir", `${path} is private (0700)`);
}

function entryProblem(entry: FileFacts, euid: number): string | undefined {
  if (entry.uid !== euid) return `${entry.path} is owned by uid ${String(entry.uid)}`;
  const wanted = entry.kind === "dir" ? 0o700 : entry.kind === "file" || entry.kind === "socket" ? 0o600 : undefined;
  if (wanted === undefined) return `${entry.path} is a ${entry.kind}`;
  if (entry.mode !== wanted) return `${entry.path} has mode ${octal(entry.mode)}, not ${octal(wanted)}`;
  return undefined;
}

/** `data-files`: every entry below the data dir has exactly its mode and is this user's; a special bit or a missing owner bit is no private file either. */
export function checkDataFiles(input: { host: boolean; euid: number; entries: readonly FileFacts[] }): Finding {
  if (!input.host) return skip("data-files", NO_HOST);
  const problems = input.entries.map((e) => entryProblem(e, input.euid)).filter((p) => p !== undefined);
  if (problems.length > 0) {
    const shown = problems.slice(0, 3).join("; ") + (problems.length > 3 ? ` and ${String(problems.length - 3)} more` : "");
    return fail("data-files", shown, "chmod 700 for directories, chmod 600 for files, owned by the service user; remove foreign links");
  }
  return ok("data-files", `${String(input.entries.length)} entries private`);
}

/** A temporary entry and where it lies (cli.md §6 `stale-temp`). */
export interface TempEntry {
  where: "data" | "backup" | "export";
  path: string;
  name: string;
  mtimeMs: number;
}

const HOUR_MS = 60 * 60 * 1000;
const DATA_TEMP = [/^\.verify-/, /^\.probe-/, /^\.backup-/, /^\.eval-/, /^\.standing-/, /^\..+\.restore-/];
const COPY_TEMP = /^\..+\.tmp-/;

function isTemp(entry: TempEntry): boolean {
  return entry.where === "data" ? DATA_TEMP.some((p) => p.test(entry.name)) : COPY_TEMP.test(entry.name);
}

/** `stale-temp`: no temporary file of verify, probe, a nightly quality run, a standing dry run, restore or a copy older than one hour. */
export function checkStaleTemp(input: { host: boolean; now: Date; entries: readonly TempEntry[] }): Finding {
  if (!input.host) return skip("stale-temp", NO_HOST);
  const stale = input.entries.filter((e) => isTemp(e) && input.now.getTime() - e.mtimeMs > HOUR_MS);
  if (stale.length > 0) {
    return fail(
      "stale-temp",
      `left over from an interrupted run: ${stale.map((e) => e.path).slice(0, 3).join(", ")}${stale.length > 3 ? ` and ${String(stale.length - 3)} more` : ""}`,
      "make sure no backup run, probe, verify, eval run, standing dry run or restore is running, then remove them",
    );
  }
  return ok("stale-temp", "no stale temporary files");
}

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

/** `disk-space` on the data dir's file system (`statfs`). */
export function checkDiskSpace(input: { host: boolean; space: { freeBytes: number; totalBytes: number } | null; largestSqliteBytes: number }): Finding {
  if (!input.host) return skip("disk-space", NO_HOST);
  if (input.space === null) return fail("disk-space", "the file system of the data dir could not be read (statfs)", "check that the data dir is mounted and readable");
  const { freeBytes, totalBytes } = input.space;
  const share = totalBytes > 0 ? freeBytes / totalBytes : 0;
  const text = `${(freeBytes / GIB).toFixed(2)} GiB free (${(share * 100).toFixed(1)} %)`;
  const remedy = "free space or grow the volume: verify and probe need room for a snapshot and a fetched copy";
  if (share < 0.02 || freeBytes < 256 * MIB || freeBytes < 2 * input.largestSqliteBytes) {
    return fail("disk-space", `${text}; the largest SQLite file is ${(input.largestSqliteBytes / MIB).toFixed(1)} MiB`, remedy);
  }
  if (share < 0.1 || freeBytes < GIB) return warn("disk-space", text, remedy);
  return ok("disk-space", text);
}

/** What the at-rest gatherer found out about the data dir's volume. */
export type AtRestDetection =
  | { kind: "encrypted"; how: string }
  | { kind: "unencrypted"; how: string }
  | { kind: "undetectable"; why: string };

const DAY_MS = 24 * HOUR_MS;

/** `at-rest`: the data dir lies on an encrypted volume, detected or attested (redaction.md §10, §11). */
export function checkAtRest(input: { host: boolean; now: Date; detection: AtRestDetection; attestedAt: string | null }): Finding {
  if (!input.host) return skip("at-rest", NO_HOST);
  const { detection } = input;
  if (detection.kind === "encrypted") return ok("at-rest", detection.how);
  const remedy = "put the data dir on an encrypted volume (LUKS, FileVault, ZFS encryption, encrypted cloud volume)";
  if (detection.kind === "unencrypted") return fail("at-rest", detection.how, remedy);
  const attest = `${remedy}; where doctor cannot see it, check it and set at_rest {kind: "volume", attested_at: "<today>"} in groundnote.json`;
  if (input.attestedAt === null) return fail("at-rest", `${detection.why}; no at_rest.attested_at in groundnote.json`, attest);
  const age = input.now.getTime() - Date.parse(`${input.attestedAt}T00:00:00Z`);
  if (age > 365 * DAY_MS) return fail("at-rest", `${detection.why}; at_rest.attested_at ${input.attestedAt} is older than 365 days`, attest);
  return warn("at-rest", `${detection.why}; attested on ${input.attestedAt}`, "renew at_rest.attested_at within 365 days after checking the volume again");
}
