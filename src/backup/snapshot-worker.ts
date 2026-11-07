import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";

/**
 * Worker body of `vacuumInto` (architecture section 11): a read-only connection to the live file
 * writes a consistent snapshot, so the service's event loop keeps answering meanwhile. Opening
 * read-only means no write can happen here; the service stays the only writer.
 */
const { source, target } = workerData as { source: string; target: string };
// `.js` in the build, `.ts` when the sources run directly, as for WORKER in snapshot.ts: a worker
// runs outside the TypeScript loader, so a static relative import has no specifier that fits both.
const connection = new URL(`../db/connection${extname(fileURLToPath(import.meta.url))}`, import.meta.url);
const { applyStoragePragmas } = (await import(connection.href)) as { applyStoragePragmas: (db: Database.Database) => void };
const db = new Database(source, { readonly: true, fileMustExist: true });
try {
  db.pragma("busy_timeout = 5000");
  applyStoragePragmas(db);
  db.prepare("VACUUM INTO ?").run(target);
} finally {
  db.close();
}
parentPort?.postMessage("done");
