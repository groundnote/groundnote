import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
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
 * Clearing runs under a second lock, `lock.clear`, created exclusively, so no two starts clear at once: the stale lock
 * is moved aside, and the own lock enters only by `link` from a temporary file. A lock another start created meanwhile
 * makes `link` fail (busy); a lock that is not the stale one is never removed (S6 of the 4d-2 review).
 */

const ID = /^[0-9A-Za-z-]{1,128}$/;
export const StateLock = z.object({ v: z.literal(1), pid: z.number().int().min(1), machine: z.string().regex(ID).nullable(), boot: z.string().regex(ID).nullable() }).strict();
export type StateLock = z.infer<typeof StateLock>;

export interface Host {
  machine: string | null;
  boot: string | null;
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
  return `${JSON.stringify(StateLock.parse({ v: 1, pid: process.pid, machine: host.machine, boot: host.boot }))}\n`;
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
  if (host.boot === null || host.machine === null) return "the boot or the machine of this host is unknown";
  if (held.machine === null || held.machine !== host.machine) return `process ${String(held.pid)} of another or an unknown machine`;
  if (held.boot === null || held.boot === host.boot) return `process ${String(held.pid)} of this boot`;
  return null;
}

/** Moves the stale lock aside under `lock.clear` and links the own lock in its place; never removes another lock. */
function clearStale(path: string, text: string, host: Host): () => void {
  const guard = `${path}.clear`;
  const guardFd = createFile(guard, content(host));
  if (guardFd === null) throw busy(path, `another start clears it, or one crashed while clearing (then remove ${basename(guard)})`);
  const own = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  const aside = `${path}.stale-${randomBytes(6).toString("hex")}`;
  try {
    renameSync(path, aside);
    // Under the guard no other start removes the lock and its dead owner cannot, so `aside` is the lock judged stale.
    if (readFileSync(aside, "utf8") !== text) {
      // Put back; where the place is taken meanwhile, the moved lock stays beside it for a person, never removed.
      try {
        linkSync(aside, path);
        rmSync(aside);
      } catch (error) {
        if (errnoOf(error) !== "EEXIST") throw error;
      }
      throw busy(path, "it changed while it was cleared");
    }
    rmSync(aside);
    const ownFd = createFile(own, content(host));
    if (ownFd === null) throw busy(path, "a temporary name was taken");
    closeSync(ownFd);
    try {
      linkSync(own, path);
    } catch (error) {
      if (errnoOf(error) === "EEXIST") throw busy(path, "another start took it");
      throw error;
    } finally {
      rmSync(own, { force: true });
    }
    return releaser(openSync(path, "r"), path);
  } finally {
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
