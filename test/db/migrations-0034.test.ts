import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { latestVersion, migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { insert, jamieSource, tempDir } from "../support/db.js";

const AT = "2026-11-09T00:00:00Z";
const HASH = "a".repeat(64);
const COLUMNS = "seq, id, source_id, source_version, profile_hash, state, attempts, invalid_attempts, next_attempt_at, runner, lease_sha256, lease_until, remedy, outcome, over_volume, created_at, updated_at";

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

const rejected = (...issues: string[]): unknown => ({ state: "rejected_output", issues });

/** A file as version 33 left it: one source, a job per issue pattern of a stored rejection, and their children. Invented data. */
beforeEach(() => {
  db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(
    db,
    scopeMigrations.filter((m) => m.version <= 33),
    (v) => {
      db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, AT);
    },
  );
  insert(db, "source", jamieSource());
  job(1, "rejected_output", rejected("entries: refused by intake (validation-failed)", "entries: refused by intake (secret-detected)"));
  job(2, "rejected_output", rejected("entries: refused by intake (identity-conflict)"));
  job(3, "rejected_output", rejected("entries: refused by intake (identity-conflict)", "entries: refused by intake (source-unknown)"));
  job(4, "rejected_output", rejected("entries: 201 over the hard limit of 200"));
  job(5, "rejected_output", rejected("window 1: output is not valid JSON"));
  job(6, "done", { state: "done", entries: 2 });
  job(7, "claimed", null, { runner: "internal", lease_sha256: "b".repeat(64), lease_until: AT });
  insert(db, "extraction_claim", { job_id: "acme-j0007", source_id: "jamie:m1", window_index: 1, window_count: 1, first_segment: 1, last_segment: 1, refs: "[]", participants: "[]" });
  insert(db, "extraction_usage", { job_id: "acme-j0006", month: "2026-11", input_tokens: 10, output_tokens: 5, cost_usd: 0.01, at: AT });
  insert(db, "extraction_entry", { job_id: "acme-j0006", n: 1, kind: "rule", outcome: "created", ref: "rule/acme-0001", code: null, at: AT });
});
afterEach(() => {
  db.close();
});

function upgrade(): void {
  migrate(db, scopeMigrations, () => {
    throw new Error("meta exists");
  });
}

describe("migration 0034 on a version-33 file with jobs (D411)", () => {
  it("derives the code of every stored rejection from its issues and leaves the ruleset unknown", () => {
    upgrade();
    expect(schemaVersion(db)).toBe(latestVersion(scopeMigrations));
    expect(db.prepare("SELECT id, rejected_code, rejected_ruleset FROM extraction_job ORDER BY seq").all()).toEqual([
      { id: "acme-j0001", rejected_code: "secret-detected", rejected_ruleset: null },
      { id: "acme-j0002", rejected_code: "identity-held", rejected_ruleset: null },
      { id: "acme-j0003", rejected_code: "intake-refused", rejected_ruleset: null },
      { id: "acme-j0004", rejected_code: "over-hard-limit", rejected_ruleset: null },
      { id: "acme-j0005", rejected_code: "invalid-output", rejected_ruleset: null },
      { id: "acme-j0006", rejected_code: null, rejected_ruleset: null },
      { id: "acme-j0007", rejected_code: null, rejected_ruleset: null },
    ]);
  });

  it("keeps every other column, the children and their keys, and sets the rehash marker", () => {
    const before = db.prepare(`SELECT ${COLUMNS} FROM extraction_job ORDER BY seq`).all();
    upgrade();
    expect(db.prepare(`SELECT ${COLUMNS} FROM extraction_job ORDER BY seq`).all()).toEqual(before);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("SELECT count(*) FROM extraction_claim").pluck().get()).toBe(1);
    expect(db.prepare("SELECT count(*) FROM extraction_usage").pluck().get()).toBe(1);
    expect(db.prepare("SELECT count(*) FROM extraction_entry").pluck().get()).toBe(1);
    expect(db.prepare("SELECT count(*) FROM extraction_rehash").pluck().get()).toBe(1);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'extraction_job' AND name LIKE 'extraction_job_%' ORDER BY name").pluck().all()).toEqual([
      "extraction_job_batch",
      "extraction_job_open",
      "extraction_job_rejected",
    ]);
  });

  it("refuses a rejection without a code, a code on another state and a ruleset without a code", () => {
    upgrade();
    const set = (sql: string, id: string): (() => void) => () => db.prepare(`UPDATE extraction_job SET ${sql} WHERE id = ?`).run(id);
    expect(set("rejected_code = NULL", "acme-j0001")).toThrow(/CHECK/);
    expect(set("rejected_code = 'secret-detected'", "acme-j0006")).toThrow(/CHECK/);
    expect(set("rejected_code = 'other'", "acme-j0001")).toThrow(/CHECK/);
    expect(set("rejected_ruleset = 'r12'", "acme-j0006")).toThrow(/CHECK/);
    expect(set("rejected_ruleset = 'r1x'", "acme-j0001")).toThrow(/CHECK/);
    expect(set("rejected_ruleset = 'r12'", "acme-j0001")).not.toThrow();
  });
});
