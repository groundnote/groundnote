import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JobState } from "../../../src/contracts/extraction.js";
import { openConnection, type Db } from "../../../src/db/connection.js";
import { migrate } from "../../../src/db/migrate.js";
import { scopeMigrations } from "../../../src/db/migrations/scope/index.js";
import { applyBudget, backfill, claimDue, health, requeueSecretRejected, sweep } from "../../../src/extraction/jobs.js";
import { currentProfileHash } from "../../../src/extraction/profile.js";
import { ExtractionStatus } from "../../../src/extraction/ops-schemas.js";
import { insert, jamieSource, tempDir } from "../../support/db.js";
import { settingsWith } from "./setup.js";

// D415: the lane of a job and the state `batched` hold the batch runner's jobs away from the single claim.
const AT = "2026-11-09T08:00:00Z";
const NOW = new Date("2026-11-09T09:00:00Z");
const HASH = "a".repeat(64);
const NO_RESERVE = { jamie: 0, mail: 0, chat: 0, notion: 0 };
const LIMITS = { jamie: 400_000, mail: 100_000, chat: 400_000, notion: 400_000 };

let db: Db;

function job(seq: number, state: string, extra: Record<string, unknown> = {}): void {
  insert(db, "extraction_job", {
    seq,
    id: `acme-j${String(seq).padStart(4, "0")}`,
    source_id: "jamie:m1",
    source_version: seq,
    profile_hash: HASH,
    state,
    created_at: AT,
    updated_at: AT,
    ...extra,
  });
}

beforeEach(() => {
  db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(db, scopeMigrations, (v) => {
    db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, AT);
  });
  insert(db, "source", jamieSource());
  insert(db, "extraction_batch", { id: "b1", provider_id: "msgbatch_b1", state: "in_progress", requests: 1, reserved_usd: 0.02, submitted_at: AT });
  job(1, "queued");
  job(2, "queued", { lane: "batch" });
  job(3, "retry_wait", { lane: "batch", next_attempt_at: AT });
  job(4, "batched", { lane: "batch", batch_id: "b1" });
});
afterEach(() => {
  db.close();
});

const claimed = (skipBatchLane = false): string[] => claimDue(db, HASH, "internal", 10, { usd: 10, reserveUsd: NO_RESERVE, limits: LIMITS, zone: "Europe/Berlin" }, 900, NOW, skipBatchLane ? "live" : null).map(({ row }) => row.id);
const stateOf = (id: string): unknown => db.prepare("SELECT state FROM extraction_job WHERE id = ?").pluck().get(id);
const laneOf = (id: string): unknown => db.prepare("SELECT state, lane, batch_id FROM extraction_job WHERE id = ?").get(id);

describe("the lane of an extraction job (D415)", () => {
  it("leaves the batch lane to the batch runner while batch is on for the scope, and never claims a batched job", () => {
    expect(claimed(true)).toEqual(["acme-j0001"]);
    expect(stateOf("acme-j0002")).toBe("queued");
    expect(stateOf("acme-j0003")).toBe("retry_wait");
    expect(stateOf("acme-j0004")).toBe("batched");
  });

  it("takes both lanes in the single claim while batch is off, still never a batched job", () => {
    expect(claimed()).toEqual(["acme-j0001", "acme-j0002", "acme-j0003"]);
    expect(stateOf("acme-j0004")).toBe("batched");
  });

  it("leaves a batched job to its batch through the sweep and the budget, also under a replaced profile", () => {
    sweep(db, "c".repeat(64), NOW);
    applyBudget(db, { usd: 0, reserveUsd: NO_RESERVE, limits: LIMITS, zone: "Europe/Berlin" }, NOW);
    expect(stateOf("acme-j0004")).toBe("batched");
    expect(stateOf("acme-j0001")).toBe("failed");
  });

  it("puts a revived job back on the live lane outside its old batch while batch is off for the scope", () => {
    const settings = settingsWith();
    const hash = currentProfileHash(settings) ?? "";
    job(5, "failed", { profile_hash: hash, lane: "batch", batch_id: "b1", outcome: JSON.stringify({ state: "failed", error: "profile-replaced" }) });
    backfill(db, "acme", settings, NOW);
    expect(laneOf("acme-j0005")).toEqual({ state: "queued", lane: "live", batch_id: null });
  });

  it("puts a requeued secret rejection back on the live lane outside its old batch while batch is off for the scope", () => {
    job(5, "rejected_output", {
      lane: "batch",
      batch_id: "b1",
      outcome: JSON.stringify({ state: "rejected_output", issues: [] }),
      rejected_code: "secret-detected",
      rejected_ruleset: "r1",
    });
    expect(requeueSecretRejected(db, HASH, "r2", NOW)).toBe(1);
    expect(laneOf("acme-j0005")).toEqual({ state: "queued", lane: "live", batch_id: null });
  });

  it("counts batched jobs in the health the status route answers with", () => {
    const states = health(db, HASH, "Europe/Berlin", NOW).states;
    expect(states).toEqual({ queued: 2, retry_wait: 1, batched: 1 });
    expect(JobState.parse("batched")).toBe("batched");
    expect(ExtractionStatus.shape.states.parse(states)).toEqual(states);
  });
});
