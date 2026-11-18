import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { insert, jamieSource, tempDir } from "../support/db.js";

// Scope migration 0053: the open jobs are measured again on windows of 60 000 characters (D447). Invented data only.

const AT = "2026-11-18T00:00:00Z";
const HASH = "a".repeat(64);
const HELD = { state: "budget", reason: "job-limit", need: 1_230_000 };

let db: Db;

function job(seq: number, state: string, outcome: unknown, extra: Record<string, unknown> = {}): void {
  insert(db, "extraction_job", {
    seq,
    id: `acme-j${String(seq).padStart(4, "0")}`,
    source_id: "jamie:m1",
    source_version: seq,
    profile_hash: HASH,
    state,
    outcome: outcome === null ? null : JSON.stringify(outcome),
    created_at: AT,
    updated_at: AT,
    need_tokens: 50_000,
    windows: 3,
    ...extra,
  });
}

/** A file as version 52 left it: an open job in every state, one held as `job-limit`, a claimed and an ended one. */
beforeEach(() => {
  db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(
    db,
    scopeMigrations.filter((m) => m.version <= 52),
    (v) => {
      db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, AT);
    },
  );
  insert(db, "source", jamieSource());
  job(1, "queued", null);
  job(2, "retry_wait", null, { next_attempt_at: AT });
  job(3, "budget", { state: "budget" });
  job(4, "budget", HELD, { need_tokens: 1_230_000, windows: 62 });
  job(5, "claimed", null, { runner: "internal", lease_sha256: "b".repeat(64), lease_until: AT });
  job(6, "empty", { state: "empty" });
});
afterEach(() => {
  db.close();
});

const rows = (): unknown[] => db.prepare("SELECT seq, state, outcome, need_tokens AS need, windows FROM extraction_job ORDER BY seq").all();

describe("migration 0053 on a version-52 file with jobs (D447)", () => {
  it("forgets the need of every open job, queues a job-limit job again and leaves claimed and ended jobs alone", () => {
    migrate(db, scopeMigrations.filter((m) => m.version <= 53), () => {
      throw new Error("meta exists");
    });
    expect(schemaVersion(db)).toBe(53);
    expect(rows()).toEqual([
      { seq: 1, state: "queued", outcome: null, need: null, windows: null },
      { seq: 2, state: "retry_wait", outcome: null, need: null, windows: null },
      { seq: 3, state: "budget", outcome: '{"state":"budget"}', need: null, windows: null },
      { seq: 4, state: "queued", outcome: null, need: null, windows: null },
      { seq: 5, state: "claimed", outcome: null, need: 50_000, windows: 3 },
      { seq: 6, state: "empty", outcome: '{"state":"empty"}', need: 50_000, windows: 3 },
    ]);
  });
});
