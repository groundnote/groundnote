import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Every test run keeps its temp folders below one run root, so that no run leaves anything behind
 * in the temp folder (a full run makes thousands of folders; 1.49 million piled up
 * once and filled the disk). The marker tells a run root of ours apart from anything else that
 * happens to share the prefix.
 */
export const RUN_PREFIX = "groundnote-test-";
export const RUN_MARKER = ".groundnote-test-run";
export const STALE_AFTER_MS = 60 * 60 * 1000;

export function createRunRoot(base: string): string {
  const root = mkdtempSync(join(base, RUN_PREFIX));
  writeFileSync(join(root, RUN_MARKER), `${String(process.pid)}\n`);
  return root;
}

/**
 * Removes run roots an aborted run left behind: only ours (prefix, marker, our uid, a real folder),
 * only those idle for longer than `STALE_AFTER_MS` and only if the process named in the marker is
 * gone. The process check keeps the root of a long-lived vitest (watch mode, IDE) that sat idle,
 * whose global setup does not run again before a rerun.
 */
export function sweepStaleRuns(base: string, now: number): string[] {
  const removed: string[] = [];
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(RUN_PREFIX)) continue;
    const root = join(base, entry.name);
    if (!isStaleRunRoot(root, now)) continue;
    rmSync(root, { recursive: true, force: true });
    removed.push(root);
  }
  return removed;
}

function isStaleRunRoot(root: string, now: number): boolean {
  try {
    const stat = lstatSync(root);
    if (stat.uid !== process.getuid?.() || now - stat.mtimeMs <= STALE_AFTER_MS) return false;
    const marker = join(root, RUN_MARKER);
    if (!lstatSync(marker).isFile()) return false;
    return !isAlive(Number(readFileSync(marker, "utf8")));
  } catch (error) {
    // Another run may remove its root between readdir and lstat; a vanished root is not ours to sweep.
    if (codeOf(error) === "ENOENT") return false;
    throw error;
  }
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return codeOf(error) === "EPERM";
  }
}

function codeOf(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}
