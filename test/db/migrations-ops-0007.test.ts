import { describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { migrate } from "../../src/db/migrate.js";
import { opsMigrations } from "../../src/db/migrations/ops/index.js";
import { insert, tempDir } from "../support/db.js";
import { join } from "node:path";

const AT = "2026-11-05T12:00:00.000Z";
const ROW = { month: "2026-11", provider: "typesafe", model: "jev-1.14.0", scope: "acme", calls: 3, unmetered_calls: 1, input_tokens: 100, output_tokens: 5, cost_nusd: 4200, updated_at: AT };

function atVersion(version: number): Db {
  const db = openConnection(join(tempDir(), "ops.sqlite"), { mustExist: false });
  const meta = (v: number): void => {
    db.prepare("INSERT INTO meta (singleton, schema_version, created_at) VALUES (1, ?, ?)").run(v, AT);
  };
  migrate(db, opsMigrations.filter((m) => m.version <= version), meta);
  return db;
}

function upgraded(): Db {
  const db = atVersion(6);
  insert(db, "ai_usage", ROW);
  migrate(db, opsMigrations, () => undefined);
  return db;
}

describe("ops migration 0007: ai_usage per grant", () => {
  it("keeps the spending of the rows before it, under no grant", () => {
    expect(upgraded().prepare("SELECT * FROM ai_usage").all()).toEqual([{ ...ROW, grant_id: "" }]);
  });

  it("one row per grant in a month, provider, model and scope", () => {
    const db = upgraded();
    insert(db, "ai_usage", { ...ROW, grant_id: "service:1" });
    insert(db, "ai_usage", { ...ROW, grant_id: "service:2" });
    expect(() => insert(db, "ai_usage", { ...ROW, grant_id: "service:1" })).toThrow(/UNIQUE/);
  });

  it("stays append-only", () => {
    const db = upgraded();
    expect(() => db.prepare("DELETE FROM ai_usage").run()).toThrow(/append-only/);
    expect(() => db.prepare("UPDATE ai_usage SET calls = calls - 1").run()).toThrow(/append-only/);
    expect(() => db.prepare("UPDATE ai_usage SET calls = calls + 1").run()).not.toThrow();
  });

  it("refuses NULL as a grant", () => {
    expect(() => upgraded().prepare("INSERT INTO ai_usage (month, provider, model, scope, grant_id, updated_at) VALUES ('2026-11', 'typesafe', 'm', 's', NULL, ?)").run(AT)).toThrow(/NOT NULL/);
  });
});
