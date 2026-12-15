import { chmodSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { vacuumInto, type Snapshot } from "../backup/snapshot.js";
import { openConnection, type Db } from "./connection.js";

/**
 * The prefix of a scratch copy's folder in the data dir, beside `.verify-*` and `.probe-*` (doctor `stale-temp`). Not in
 * the backup: it copies the scope files and `ops.sqlite` by their paths and never walks the data dir.
 */
export const SCRATCH_PREFIX = ".standing-";

declare const scratch: unique symbol;

/** A handle on a scratch copy; the brand keeps a live scope file's `Db` out of what writes on a copy (D499). */
export type ScratchDb = Db & { readonly [scratch]: true };

/** A scope file's copy to write on and throw away: `dispose` closes it and removes its folder, also after an error. */
export interface ScratchCopy {
  readonly db: ScratchDb;
  dispose(): void;
}

/**
 * A copy of the scope file `live` in a fresh folder of `dataDir`, opened as a scope file is (D499): `VACUUM INTO` through a
 * read-only connection in a worker (`vacuumInto`, as `verify` takes its baseline), so it is one consistent state of the
 * file at the time it was read while the live connection writes on, and the event loop turns meanwhile. The folder is
 * 0700 and the file 0600, as every data file; the copy holds the scope's plaintext until `dispose`.
 */
export async function scratchCopy(live: string, dataDir: string, snapshot: Snapshot = vacuumInto): Promise<ScratchCopy> {
  const dir = mkdtempSync(join(dataDir, SCRATCH_PREFIX));
  const remove = (): void => {
    rmSync(dir, { recursive: true, force: true });
  };
  let db: Db;
  try {
    chmodSync(dir, 0o700);
    const path = join(dir, "scope.sqlite");
    await snapshot(live, path);
    chmodSync(path, 0o600);
    db = openConnection(path, { mustExist: true });
  } catch (error) {
    remove();
    throw error;
  }
  return {
    db: db as ScratchDb,
    // The folder goes even where the close fails: it holds the scope's plaintext (security review of D499).
    dispose: () => {
      try {
        db.close();
      } finally {
        remove();
      }
    },
  };
}

/**
 * Removes the scratch copies a killed process left in `dataDir`; at the start, before any job can hold one. Answers the
 * names it removed.
 */
export function sweepScratch(dataDir: string): string[] {
  const left = readdirSync(dataDir).filter((name) => name.startsWith(SCRATCH_PREFIX));
  for (const name of left) rmSync(join(dataDir, name), { recursive: true, force: true });
  return left;
}
