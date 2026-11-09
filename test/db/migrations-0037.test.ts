import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { latestVersion, migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { insert, jamieSource, tempDir } from "../support/db.js";

const AT = "2026-11-09T00:00:00Z";
const HASH = "a".repeat(64);
const COLUMNS =
  "seq, id, source_id, source_version, profile_hash, state, attempts, invalid_attempts, next_attempt_at, runner, lease_sha256, lease_until, remedy, outcome, over_volume, created_at, updated_at, rejected_code, rejected_ruleset";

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
    ...extra,
  });
}

const batch = (id: string, extra: Record<string, string | number | null> = {}): Record<string, string | number | null> => ({
  id,
  provider_id: `msgbatch_${id}`,
  state: "in_progress",
  requests: 2,
  reserved_usd: 0.05,
  submitted_at: AT,
  ...extra,
});

/** A file as version 36 left it: one source, a queued, a claimed and a finished job, and their children. Invented data. */
beforeEach(() => {
  db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(
    db,
    scopeMigrations.filter((m) => m.version <= 36),
    (v) => {
      db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, AT);
    },
  );
  insert(db, "source", jamieSource());
  job(1, "queued", null);
  job(2, "claimed", null, { runner: "internal", lease_sha256: "b".repeat(64), lease_until: AT });
  job(3, "rejected_output", { state: "rejected_output", issues: [] }, { rejected_code: "secret-detected", rejected_ruleset: "r12" });
  insert(db, "extraction_claim", { job_id: "acme-j0002", source_id: "jamie:m1", window_index: 1, window_count: 1, first_segment: 1, last_segment: 1, refs: "[]", participants: "[]" });
  insert(db, "extraction_usage", { job_id: "acme-j0003", month: "2026-11", input_tokens: 10, output_tokens: 5, cost_usd: 0.01, at: AT });
});
afterEach(() => {
  db.close();
});

function upgrade(): void {
  migrate(db, scopeMigrations, () => {
    throw new Error("meta exists");
  });
}

describe("migration 0037 on a version-36 file with jobs (D415)", () => {
  it("puts every stored job on the live lane outside any batch and keeps every other column and the children", () => {
    const before = db.prepare(`SELECT ${COLUMNS} FROM extraction_job ORDER BY seq`).all();
    upgrade();
    expect(schemaVersion(db)).toBe(latestVersion(scopeMigrations));
    expect(db.prepare(`SELECT ${COLUMNS} FROM extraction_job ORDER BY seq`).all()).toEqual(before);
    expect(db.prepare("SELECT DISTINCT lane, batch_id FROM extraction_job").all()).toEqual([{ lane: "live", batch_id: null }]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("SELECT count(*) FROM extraction_claim").pluck().get()).toBe(1);
    expect(db.prepare("SELECT count(*) FROM extraction_usage").pluck().get()).toBe(1);
    expect(db.prepare("SELECT count(*) FROM extraction_batch").pluck().get()).toBe(0);
  });

  it("holds a batched job only on the batch lane and in a batch that exists", () => {
    upgrade();
    insert(db, "extraction_batch", batch("b1"));
    const set = (sql: string, id = "acme-j0001"): (() => void) => () => db.prepare(`UPDATE extraction_job SET ${sql} WHERE id = ?`).run(id);
    expect(set("lane = 'other'")).toThrow(/CHECK/);
    expect(set("state = 'batched'")).toThrow(/CHECK/);
    expect(set("state = 'batched', batch_id = 'b1'")).toThrow(/CHECK/);
    expect(set("state = 'batched', lane = 'batch'")).toThrow(/CHECK/);
    expect(set("state = 'batched', lane = 'batch', batch_id = 'missing'")).toThrow(/FOREIGN KEY/);
    expect(set("state = 'batched', lane = 'batch', batch_id = 'b1'")).not.toThrow();
    expect(set("lane = 'batch'", "acme-j0003")).not.toThrow();
  });

  it("refuses a batch without a provider id once submitted, an unknown state and an ended batch without its end", () => {
    upgrade();
    expect(() => insert(db, "extraction_batch", batch("b1", { provider_id: null }))).toThrow(/CHECK/);
    expect(() => insert(db, "extraction_batch", batch("b2", { state: "done" }))).toThrow(/CHECK/);
    expect(() => insert(db, "extraction_batch", batch("b3", { state: "ended" }))).toThrow(/CHECK/);
    expect(() => insert(db, "extraction_batch", batch("b4", { requests: 0 }))).toThrow(/CHECK/);
    expect(() => insert(db, "extraction_batch", batch("b5", { state: "submitting", provider_id: null }))).not.toThrow();
    expect(() => insert(db, "extraction_batch", batch("b6", { state: "ended", ended_at: AT, expires_at: AT }))).not.toThrow();
  });
});
