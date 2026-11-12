import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { HolderError } from "./config.js";

/**
 * The lock of `state_dir` (docs/architecture.md §16.14 4d-2, decided by the coordinator 2026-11-12, variant B): a file
 * created exclusively that names the process, the machine and the boot it runs in. A lock of the same machine and
 * another boot is left over from before a restart or a power loss, when no process of it can run; the start clears it
 * and reports it (`sealed-holder-lock-cleared`). A lock of the same boot, of another or an unknown machine (a
 * `state_dir` on a shared volume), one that does not parse, or any lock while the own boot or machine is unknown stays:
 * `sealed-holder-state-busy`, cleared by a person as the guide says (fail-closed).
 *
 * The boot is named by the system's id of the boot, not by its boot time: on macOS `kern.boottime` moves when the
 * clock is stepped (it is kept as now minus uptime), so a lock of the same boot could look older; `os.uptime()` has
 * the same flaw and second noise. Linux gives `/proc/sys/kernel/random/boot_id`, macOS `kern.bootsessionuuid`, a UUID
 * made at every boot that no clock change touches.
 *
 * A machine id alone does not prove the same machine: a placeholder (`uninitialized`, zeros) or a cloned VM shares it.
 * So the lock also names `local`, a random id the holder makes once outside `state_dir` (`localHostId`), and only a
 * lock with the same machine id and the same local id is cleared; a placeholder machine id counts as unknown.
 *
 * Clearing runs under a second lock, `lock.clear`, created exclusively, so no two starts clear at once. Under it the
 * lock is read again and must still be the one judged stale; only then the own lock replaces it by one `rename`, so
 * the place is never empty and a start that creates the lock exclusively cannot take it meanwhile. A lock that is not
 * the stale one is never replaced (S6 and the commit review of 4d-2).
 */

const ID = /^[0-9A-Za-z-]{1,128}$/;
const LOCAL_ID = /^[0-9a-f]{64}$/;
export const StateLock = z
  .object({ v: z.literal(1), pid: z.number().int().min(1), machine: z.string().regex(ID).nullable(), boot: z.string().regex(ID).nullable(), local: z.string().regex(LOCAL_ID).nullable() })
  .strict();
export type StateLock = z.infer<typeof StateLock>;

export interface Host {
  machine: string | null;
  boot: string | null;
  /** The holder's own id of this machine (`localHostId`), null where it cannot be read or made. */
  local: string | null;
}

/** systemd's id before the first boot completes, and ids of zeros or of all bits set, as images and some VMs ship them. */
const PLACEHOLDER_MACHINE = /^(uninitialized|[0-]+|[fF-]+)$/;

/** The machine id only where it can name one machine. */
function usableMachine(id: string | null): string | null {
  return id === null || PLACEHOLDER_MACHINE.test(id) ? null : id;
}

/**
 * The file of `localHostId`: in the holder user's home, outside `state_dir`, so a `state_dir` copied or shared with
 * another machine does not carry it; per user and machine as the holder runs once per machine and user. Only the holder
 * user may own it, mode 0600 in a directory 0700.
 */
export function localIdPath(home: string): string {
  return join(home, ".local", "state", "groundnote", "holder-host-id");
}

function readLocalId(path: string, uid: number): string | null {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o077) !== 0) return null;
  const id = readFileSync(path, "utf8").trim();
  return LOCAL_ID.test(id) ? id : null;
}

/** Reads the holder's local id of this machine, made at the first call; null where it is not the holder user's own. */
export function localHostId(home: string, uid: number): string | null {
  const path = localIdPath(home);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const dir = lstatSync(dirname(path));
    if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077) !== 0) return null;
    const fd = createFile(path, `${randomBytes(32).toString("hex")}\n`);
    if (fd !== null) closeSync(fd);
    return readLocalId(path, uid);
  } catch (error) {
    if (errnoOf(error) === undefined) throw error;
    return null;
  }
}

/** This machine as the lock names it: machine id, boot id and the holder's local id. */
export function holderHost(home: string, uid: number): Host {
  return { machine: readMachineId(), boot: bootId(), local: localHostId(home, uid) };
}

function errnoOf(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

function readId(path: string): string | null {
  try {
    const id = readFileSync(path, "utf8").trim();
    return ID.test(id) ? id : null;
  } catch (error) {
    if (errnoOf(error) === undefined) throw error;
    return null;
  }
}

/** The id of the running boot, or null where none can be read: then no lock is ever cleared. */
export function bootId(): string | null {
  const linux = readId("/proc/sys/kernel/random/boot_id");
  if (linux !== null || process.platform !== "darwin") return linux;
  const out = spawnSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8", shell: false, timeout: 5_000 });
  const id = out.status === 0 ? out.stdout.trim() : "";
  return ID.test(id) ? id : null;
}

/** `/etc/machine-id`, or on macOS the platform UUID; null where neither can be read. */
export function readMachineId(): string | null {
  const linux = readId("/etc/machine-id");
  if (linux !== null || process.platform !== "darwin") return linux;
  const out = spawnSync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { encoding: "utf8", shell: false, timeout: 5_000 });
  return /"IOPlatformUUID" = "([0-9A-F-]{36})"/.exec(out.stdout)?.[1] ?? null;
}

function content(host: Host): string {
  return `${JSON.stringify(StateLock.parse({ v: 1, pid: process.pid, machine: host.machine, boot: host.boot, local: host.local }))}\n`;
}

/** Writes `text` to a new file (0600, exclusive) and syncs it; null when the path exists. */
function createFile(path: string, text: string): number | null {
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    if (errnoOf(error) === "EEXIST") return null;
    throw error;
  }
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(path, { force: true });
    throw error;
  }
  return fd;
}

function releaser(fd: number, path: string): () => void {
  return () => {
    closeSync(fd);
    rmSync(path, { force: true });
  };
}

function busy(path: string, why: string): HolderError {
  return new HolderError("sealed-holder-state-busy", `${path} exists (${why}): another run holds the state, or one crashed in this boot (then check that none runs and remove the file)`);
}

function readLock(text: string): StateLock | null {
  try {
    const parsed = StateLock.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/** Why `held` is not stale for `host`, or null when it is a lock of this machine from an earlier boot. */
function notStale(held: StateLock, host: Host): string | null {
  if (host.boot === null || usableMachine(host.machine) === null || host.local === null) return "the boot, the machine or the local id of this host is unknown";
  if (held.machine !== host.machine || held.local !== host.local) return `process ${String(held.pid)} of another or an unknown machine`;
  if (held.boot === null || held.boot === host.boot) return `process ${String(held.pid)} of this boot`;
  return null;
}

/** The lock's text now, or null where it is gone or unreadable. */
function lockText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (errnoOf(error) === undefined) throw error;
    return null;
  }
}

/** Replaces the stale lock `text` by the own one under `lock.clear`; never replaces another lock. */
function clearStale(path: string, text: string, host: Host): () => void {
  const guard = `${path}.clear`;
  const guardFd = createFile(guard, content(host));
  if (guardFd === null) throw busy(path, `another start clears it, or one crashed while clearing (then remove ${basename(guard)})`);
  const own = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    // Another start may have cleared it and taken the place between the first read and the guard; the same text is
    // the same lock, judged stale already.
    if (lockText(path) !== text) throw busy(path, "it changed while it was judged");
    const ownFd = createFile(own, content(host));
    if (ownFd === null) throw busy(path, "a temporary name was taken");
    closeSync(ownFd);
    // The only change of `path` while clearing: it never stands empty, so an exclusive create cannot take it meanwhile.
    renameSync(own, path);
    return releaser(openSync(path, "r"), path);
  } finally {
    rmSync(own, { force: true });
    closeSync(guardFd);
    rmSync(guard, { force: true });
  }
}

export interface TakenLock {
  release: () => void;
  /** The lock of an earlier boot this start cleared, or null. */
  cleared: StateLock | null;
}

/** Takes the lock at `path` for this process on `host`; clears a lock of this machine's earlier boot as the module says. */
export function takeStateLock(path: string, host: Host): TakenLock {
  const fd = createFile(path, content(host));
  if (fd !== null) return { release: releaser(fd, path), cleared: null };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (errnoOf(error) === undefined) throw error;
    throw busy(path, "it cannot be read");
  }
  const held = readLock(text);
  if (held === null) throw busy(path, "it names no process, machine and boot");
  const why = notStale(held, host);
  if (why !== null) throw busy(path, why);
  return { release: clearStale(path, text, host), cleared: held };
}
