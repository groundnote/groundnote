import { lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
 * Removes run roots an aborted run left behind: only ours (prefix, marker, our uid, a real folder)
 * and only those idle for longer than `STALE_AFTER_MS`. A running run creates a folder per test
 * file in its root, which moves the root's mtime, so a live run of another session stays.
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
  const stat = lstatSync(root);
  if (stat.uid !== process.getuid?.()) return false;
  if (now - stat.mtimeMs <= STALE_AFTER_MS) return false;
  try {
    return lstatSync(join(root, RUN_MARKER)).isFile();
  } catch {
    return false;
  }
}
