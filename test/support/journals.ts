import { openConnection, type Db } from "../../src/db/connection.js";
import { migrate } from "../../src/db/migrate.js";
import { opsMigrations } from "../../src/db/migrations/ops/index.js";
import { jsonLogger, type Logger } from "../../src/log.js";
import { HolderJournals } from "../../src/sealed/holder-journal.js";

/** The head of an empty journal (16.18 4i-4, d8): what a holder without a journal line sends. */
export const EMPTY_HEAD = { journal_lines: 0, journal_sha256: "0".repeat(64), journal_prev: "0".repeat(64) } as const;

/** An ops file in memory with every ops migration, for the journal heads the host keeps. */
export function opsInMemory(): Db {
  const db = openConnection(":memory:", { mustExist: false });
  migrate(db, opsMigrations, (v) => {
    db.prepare("INSERT INTO meta (singleton, schema_version, created_at) VALUES (1, ?, ?)").run(v, "2026-11-18T10:00:00.000Z");
  });
  return db;
}

export function testJournals(log: Logger = jsonLogger(() => undefined), db: Db = opsInMemory()): HolderJournals {
  return new HolderJournals(db, log);
}
