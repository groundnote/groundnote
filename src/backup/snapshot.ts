import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

/** Writes a consistent snapshot of `source` to `target` (which must not exist). */
export type Snapshot = (source: string, target: string) => Promise<void>;

/** The worker next to this module: `.js` in the build, `.ts` when the sources run directly. */
const WORKER = new URL(`./snapshot-worker${extname(fileURLToPath(import.meta.url))}`, import.meta.url);

/** `VACUUM INTO` through a read-only connection in a worker thread (better-sqlite3 is synchronous). */
export const vacuumInto: Snapshot = (source, target) =>
  new Promise((resolve, reject) => {
    const worker = new Worker(WORKER, { workerData: { source, target } });
    let done = false;
    worker.once("message", () => {
      done = true;
    });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (done && code === 0) resolve();
      else reject(new Error(`snapshot worker exited with code ${String(code)}`));
    });
  });
