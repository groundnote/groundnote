import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { insert, jamieSource, tempDir } from "../support/db.js";

// Scope migrations 0056 to 0059: the charge of a usage row (D449), the input factor (D450), the grant of a claim and the
// token-limit jobs that ran out of their estimate (D451, review R2 and R4). Invented data only.

const AT = "2026-11-18T00:00:00Z";
const HASH = "a".repeat(64);
const HELD = { state: "budget", reason: "job-limit", need: 1_230_000 };
const id = (seq: number): string => `acme-j${String(seq).padStart(4, "0")}`;

let db: Db;

function job(seq: number, state: string, outcome: unknown, extra: Record<string, unknown> = {}): void {
  insert(db, "extraction_job", {
    seq,
    id: id(seq),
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

const usage = (seq: number, input: number, output: number): void => {
  insert(db, "extraction_usage", { job_id: id(seq), month: "2026-11", input_tokens: input, output_tokens: output, cost_usd: 0.01, at: AT });
};

const upTo = (version: number): void => {
  migrate(db, scopeMigrations.filter((m) => m.version <= version), () => {
    throw new Error("meta exists");
  });
  expect(schemaVersion(db)).toBe(version);
};

/** A file as version 55 left it: open, held, claimed and ended jobs, three of them failed at a token limit of 100 000. */
beforeEach(() => {
  db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(
    db,
    scopeMigrations.filter((m) => m.version <= 55),
    (v) => {
      db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, AT);
    },
  );
  insert(db, "source", jamieSource());
  job(1, "queued", null);
  job(2, "budget", HELD, { need_tokens: 1_230_000, windows: 62 });
  job(3, "claimed", null, { runner: "internal", lease_sha256: "b".repeat(64), lease_until: AT });
  // Ran out below the limit: 60 000 of 100 000.
  job(4, "failed", { state: "failed", error: "token-limit:100000" });
  usage(4, 60_000, 0);
  // Reached the limit.
  job(5, "failed", { state: "failed", error: "token-limit:100000" });
  usage(5, 100_000, 500);
  // Queued again in place after 90 000 (D438); its last pass booked 50 000 of the limit.
  job(6, "failed", { state: "failed", error: "token-limit:100000" }, { tokens_before_pass: 90_000 });
  usage(6, 90_000, 0);
  usage(6, 49_000, 1_000);
  job(7, "failed", { state: "failed", error: "deliver-failed:TypeError" });
});
afterEach(() => {
  db.close();
});

describe("migration 0056 on a version-55 file with usage (D449)", () => {
  it("charges every row booked before it in full and keeps the rows append-only", () => {
    upTo(56);
    expect(db.prepare("SELECT job_id, charged_tokens AS charged FROM extraction_usage ORDER BY id").all()).toEqual([
      { job_id: id(4), charged: 60_000 },
      { job_id: id(5), charged: 100_500 },
      { job_id: id(6), charged: 90_000 },
      { job_id: id(6), charged: 50_000 },
    ]);
    expect(() => db.prepare("UPDATE extraction_usage SET charged_tokens = 1").run()).toThrow(/append-only/);
  });
});

describe("migration 0057 on a version-56 file with jobs (D450)", () => {
  it("forgets the need of every open job, queues a job-limit job again and leaves claimed and ended jobs alone", () => {
    upTo(57);
    expect(db.prepare("SELECT seq, state, outcome IS NULL AS cleared, need_tokens AS need, windows FROM extraction_job WHERE seq <= 4 ORDER BY seq").all()).toEqual([
      { seq: 1, state: "queued", cleared: 1, need: null, windows: null },
      { seq: 2, state: "queued", cleared: 1, need: null, windows: null },
      { seq: 3, state: "claimed", cleared: 1, need: 50_000, windows: 3 },
      { seq: 4, state: "failed", cleared: 0, need: 50_000, windows: 3 },
    ]);
  });
});

describe("migrations 0058 and 0059 on a version-57 file (D451, review R2 and R4)", () => {
  it("adds the grant unknown to every job, and renames a token-limit job whose last pass stayed below the limit", () => {
    upTo(59);
    expect(db.prepare("SELECT count(*) FROM extraction_job WHERE granted_tokens IS NOT NULL").pluck().get()).toBe(0);
    expect(db.prepare("SELECT seq, outcome FROM extraction_job WHERE state = 'failed' ORDER BY seq").all()).toEqual([
      { seq: 4, outcome: '{"state":"failed","error":"token-estimate-exhausted:0"}' },
      { seq: 5, outcome: '{"state":"failed","error":"token-limit:100000"}' },
      { seq: 6, outcome: '{"state":"failed","error":"token-estimate-exhausted:0"}' },
      { seq: 7, outcome: '{"state":"failed","error":"deliver-failed:TypeError"}' },
    ]);
  });
});
