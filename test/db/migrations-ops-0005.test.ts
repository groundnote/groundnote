import { afterEach, describe, expect, it } from "vitest";
import { latestVersion, schemaVersion } from "../../src/db/migrate.js";
import { opsMigrations } from "../../src/db/migrations/ops/index.js";
import { closeStores, insert, openStores, tempDir, type Stores } from "../support/db.js";

const AT = "2026-11-05T12:00:00.000Z";
const JOB = { feeder: "f", kind: "jamie-meeting", dedupe: "d", locator: "{}", state: "queued", created_at: AT, updated_at: AT };
const WATCH = { feeder: "f", scope: "acme", source_id: "s", external_id: "e", stored_at: AT, next_check: null, step: 0, last_sha: "a".repeat(64), deleted_at: null };

const open: Stores[] = [];
afterEach(() => {
  for (const stores of open.splice(0)) closeStores(stores);
});

function ops(): Stores["ops"]["db"] {
  const stores = openStores(tempDir());
  open.push(stores);
  return stores.ops.db;
}

describe("ops migration 0005", () => {
  it("brings ops.sqlite to the newest version with the four feeder tables", () => {
    const db = ops();
    expect(schemaVersion(db)).toBe(latestVersion(opsMigrations));
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'feeder_%' ORDER BY name").all();
    expect(tables).toEqual([{ name: "feeder_cursor" }, { name: "feeder_job" }, { name: "feeder_subscription" }, { name: "feeder_watch" }]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["a kind off the list", { kind: "other" }],
    ["a state off the list", { state: "done" }],
    ["a locator that is no JSON", { locator: "x" }],
    ["a time without Z", { created_at: "2026-11-05 12:00" }],
    ["negative attempts", { attempts: -1 }],
  ])("feeder_job refuses %s", (_name, change) => {
    const row = { ...JOB, ...change } as Record<string, string | number | null>;
    expect(() => insert(ops(), "feeder_job", row)).toThrow(/CHECK/);
  });

  it("feeder_job has one row per feeder and dedupe", () => {
    const db = ops();
    insert(db, "feeder_job", JOB);
    insert(db, "feeder_job", { ...JOB, feeder: "g" });
    expect(() => insert(db, "feeder_job", JOB)).toThrow(/UNIQUE/);
  });

  it.each<[string, Record<string, string | number | null>]>([
    ["a step off the scale", { step: 4 }],
    ["a hash of the wrong length", { last_sha: "a" }],
    ["a hash that is no hex", { last_sha: "g".repeat(64) }],
  ])("feeder_watch refuses %s", (_name, change) => {
    expect(() => insert(ops(), "feeder_watch", { ...WATCH, ...change })).toThrow(/CHECK/);
  });

  it("feeder_subscription knows the three folders", () => {
    const row = { feeder: "f", mailbox: "m", folder: "drafts", subscription_id: "s", expires_at: AT, renew_at: AT, state: "active" };
    expect(() => insert(ops(), "feeder_subscription", row)).toThrow(/CHECK/);
  });
});
