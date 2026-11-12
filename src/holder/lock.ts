import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { z } from "zod";
import { HolderError } from "./config.js";

/**
 * The lock of `state_dir` (docs/architecture.md §16.14 4d-2, decided by the coordinator 2026-11-12, variant B): a file
 * created exclusively that names the process and the boot it runs in. A lock of another boot is left over from before
 * a restart or a power loss, when no process of it can run; the start clears it and reports it
 * (`sealed-holder-lock-cleared`). A lock of the same boot, one that does not parse, or any lock while the own boot is
 * unknown stays: `sealed-holder-state-busy`, cleared by a person as the guide says (fail-closed).
 *
 * The boot is named by the system's id of the boot, not by its boot time: on macOS `kern.boottime` moves when the
 * clock is stepped (it is kept as now minus uptime), so a lock of the same boot could look older; `os.uptime()` has
 * the same flaw and second noise. Linux gives `/proc/sys/kernel/random/boot_id`, macOS `kern.bootsessionuuid`, a UUID
 * made at every boot that no clock change touches.
 */

const BOOT = /^[0-9A-Za-z-]{1,64}$/;
export const StateLock = z.object({ v: z.literal(1), pid: z.number().int().min(1), boot: z.string().regex(BOOT).nullable() }).strict();
export type StateLock = z.infer<typeof StateLock>;

function errnoOf(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

/** The id of the running boot, or null where none can be read: then no lock is ever cleared. */
export function bootId(): string | null {
  try {
    const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (BOOT.test(id)) return id;
  } catch (error) {
    if (errnoOf(error) === undefined) throw error;
  }
  if (process.platform !== "darwin") return null;
  const out = spawnSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8", shell: false, timeout: 5_000 });
  const id = out.status === 0 ? out.stdout.trim() : "";
  return BOOT.test(id) ? id : null;
}

function create(path: string, boot: string | null): (() => void) | null {
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    if (errnoOf(error) === "EEXIST") return null;
    throw error;
  }
  try {
    writeSync(fd, `${JSON.stringify(StateLock.parse({ v: 1, pid: process.pid, boot }))}\n`);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(path, { force: true });
    throw error;
  }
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

export interface TakenLock {
  release: () => void;
  /** The lock of another boot this start cleared, or null. */
  cleared: StateLock | null;
}

/** Takes the lock at `path` for this process in boot `boot`; clears a lock of another boot as the module says. */
export function takeStateLock(path: string, boot: string | null): TakenLock {
  const fresh = create(path, boot);
  if (fresh !== null) return { release: fresh, cleared: null };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (errnoOf(error) === undefined) throw error;
    throw busy(path, "it cannot be read");
  }
  const held = readLock(text);
  if (held === null) throw busy(path, "it names no process and boot");
  if (boot === null) throw busy(path, "the boot of this machine is unknown");
  if (held.boot === null || held.boot === boot) throw busy(path, `process ${String(held.pid)} of this boot`);
  // Moved aside first and compared there, so a lock another start took meanwhile is never removed.
  const aside = `${path}.stale-${randomBytes(6).toString("hex")}`;
  try {
    renameSync(path, aside);
  } catch (error) {
    if (errnoOf(error) !== "ENOENT") throw error;
    throw busy(path, "another start cleared it");
  }
  if (readFileSync(aside, "utf8") !== text) {
    try {
      linkSync(aside, path);
    } catch (error) {
      if (errnoOf(error) !== "EEXIST") throw error;
    }
    rmSync(aside);
    throw busy(path, "another start took it");
  }
  rmSync(aside);
  const taken = create(path, boot);
  if (taken === null) throw busy(path, "another start took it");
  return { release: taken, cleared: held };
}
