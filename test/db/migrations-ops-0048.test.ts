import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { migrate } from "../../src/db/migrate.js";
import { opsMigrations } from "../../src/db/migrations/ops/index.js";
import { insert, tempDir } from "../support/db.js";

const AT = "2026-11-05T12:00:00.000Z";
const LATER = "2026-11-06T12:00:00.000Z";

const BEFORE = [
  { seq: 1, id: "person:1", kind: "person", auth: "email", identity: "p@example.org", scopes: '["acme","beta"]', rights: '["read","decide","redact"]', label: null, active: 1, created_at: AT, disabled_at: null },
  { seq: 2, id: "person:2", kind: "person", auth: "email", identity: "q@example.org", scopes: '["acme"]', rights: '["read"]', label: "old", active: 0, created_at: AT, disabled_at: LATER },
  { seq: 3, id: "service:3", kind: "service", auth: "bearer", identity: "a".repeat(64), scopes: '["acme"]', rights: '["read","propose"]', label: "feeder", active: 1, created_at: AT, disabled_at: null },
  { seq: 4, id: "service:4", kind: "service", auth: "access-service", identity: "runner.example", scopes: '["beta"]', rights: '["read"]', label: null, active: 0, created_at: AT, disabled_at: LATER },
  { seq: 5, id: "service:5", kind: "service", auth: "access-service", identity: "runner.example", scopes: '["beta"]', rights: '["read","extract"]', label: null, active: 1, created_at: AT, disabled_at: null },
];

function atVersion(version: number): Db {
  const db = openConnection(join(tempDir(), "ops.sqlite"), { mustExist: false });
  migrate(db, opsMigrations.filter((m) => m.version <= version), (v) => {
    db.prepare("INSERT INTO meta (singleton, schema_version, created_at) VALUES (1, ?, ?)").run(v, AT);
  });
  return db;
}

function upgraded(): Db {
  const db = atVersion(42);
  for (const row of BEFORE) insert(db, "grant", row);
  migrate(db, opsMigrations, () => undefined);
  return db;
}

const agent = {
  seq: 9, id: "agent:9", kind: "agent", auth: "agent-bearer", identity: "b".repeat(64), scopes: '["acme"]', rights: '["read"]',
  label: null, active: 1, created_at: AT, disabled_at: null, expires_at: LATER,
};

describe("ops migration 0048: agent grants", () => {
  it("keeps every person and service row, active and disabled, with every column unchanged", () => {
    const db = upgraded();
    expect(db.prepare("SELECT * FROM grant ORDER BY seq").all()).toEqual(BEFORE.map((row) => ({ ...row, expires_at: null })));
  });

  it("creates the index and the three triggers of grant again", () => {
    const names = upgraded().prepare("SELECT type, name FROM sqlite_master WHERE tbl_name = 'grant' AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY name").all();
    expect(names).toEqual([
      { type: "index", name: "grant_active_identity" },
      { type: "trigger", name: "grant_disable_only" },
      { type: "trigger", name: "grant_no_delete" },
      { type: "trigger", name: "grant_redact_person_only" },
    ]);
  });

  it("still refuses changes other than disable, and deletes, also of expires_at", () => {
    const db = upgraded();
    insert(db, "grant", agent);
    for (const change of ["label = 'x'", "rights = '[\"read\"]'", "identity = 'z@example.org'"]) {
      expect(() => db.prepare(`UPDATE grant SET ${change} WHERE id = 'person:1'`).run()).toThrow(/grant-disable-only/);
    }
    expect(() => db.prepare("UPDATE grant SET active = 1, disabled_at = NULL WHERE id = 'person:2'").run()).toThrow(/grant-disable-only/);
    expect(() => db.prepare("UPDATE grant SET expires_at = '2026-12-01T00:00:00.000Z' WHERE id = 'agent:9'").run()).toThrow(/grant-disable-only/);
    expect(() => db.prepare("UPDATE grant SET active = 0, disabled_at = ?, expires_at = '2026-12-01T00:00:00.000Z' WHERE id = 'agent:9'").run(LATER)).toThrow(/grant-disable-only/);
    expect(() => db.prepare("DELETE FROM grant WHERE id = 'service:4'").run()).toThrow(/append-only/);
    db.prepare("UPDATE grant SET active = 0, disabled_at = ? WHERE id = 'agent:9'").run(LATER);
    expect(db.prepare("SELECT active, expires_at FROM grant WHERE id = 'agent:9'").get()).toEqual({ active: 0, expires_at: LATER });
  });

  it("still refuses decide and redact on a service and one active grant per identity", () => {
    const db = upgraded();
    const service = { seq: 10, id: "service:10", kind: "service", auth: "bearer", identity: "c".repeat(64), scopes: '["acme"]', rights: '["read"]', label: null, active: 1, created_at: AT, disabled_at: null };
    expect(() => insert(db, "grant", { ...service, rights: '["read","decide"]' })).toThrow(/CHECK constraint/);
    expect(() => insert(db, "grant", { ...service, rights: '["read","redact"]' })).toThrow(/redact-person-only/);
    expect(() => insert(db, "grant", { ...service, identity: "a".repeat(64) })).toThrow(/UNIQUE constraint/);
  });

  it("takes over a stored service bearer hash and refuses a bearer identity that is no SHA-256 hex", () => {
    const db = upgraded();
    expect(db.prepare("SELECT identity FROM grant WHERE id = 'service:3'").pluck().get()).toBe("a".repeat(64));
    const service = { seq: 10, id: "service:10", kind: "service", auth: "bearer", scopes: '["acme"]', rights: '["read"]', label: null, active: 1, created_at: AT, disabled_at: null };
    for (const identity of [`gn_${"A".repeat(43)}`, "c".repeat(63), "c".repeat(65), "C".repeat(64)]) {
      expect(() => insert(db, "grant", { ...service, identity })).toThrow(/CHECK constraint/);
    }
    insert(db, "grant", { ...service, identity: "c".repeat(64) });
    insert(db, "grant", { ...service, seq: 11, id: "service:11", auth: "access-service", identity: "gn_looks-like-a-token.example" });
  });

  it("refuses to migrate an ops file whose service bearer row holds no SHA-256 hex, and leaves it as it was", () => {
    const db = atVersion(42);
    insert(db, "grant", { seq: 1, id: "service:1", kind: "service", auth: "bearer", identity: `gn_${"A".repeat(43)}`, scopes: '["acme"]', rights: '["read"]', label: null, active: 1, created_at: AT, disabled_at: null });
    expect(() => {
      migrate(db, opsMigrations, () => undefined);
    }).toThrow(/CHECK constraint/);
    expect(db.prepare("SELECT schema_version FROM meta").pluck().get()).toBe(42);
    expect(db.prepare("SELECT identity FROM grant").pluck().all()).toEqual([`gn_${"A".repeat(43)}`]);
  });

  it("accepts an agent row with read, an expiry after creation and an agent auth kind", () => {
    const db = upgraded();
    insert(db, "grant", agent);
    insert(db, "grant", { ...agent, seq: 10, id: "agent:10", auth: "access-agent", identity: "runner.example" });
    expect(db.prepare("SELECT id FROM grant WHERE identity = 'runner.example' AND active = 1 ORDER BY seq").pluck().all()).toEqual(["service:5", "agent:10"]);
    expect(() => insert(db, "grant", { ...agent, seq: 11, id: "agent:11", auth: "access-agent", identity: "runner.example" })).toThrow(/UNIQUE constraint/);
  });

  it.each([
    ["an agent without expires_at", { expires_at: null }],
    ["an agent whose expires_at equals created_at", { expires_at: AT }],
    ["an agent whose expires_at is before created_at", { expires_at: "2026-11-04T12:00:00.000Z" }],
    ["an agent with expires_at not in UTC", { expires_at: "2026-11-06T13:00:00+01:00" }],
    ["an agent whose expires_at matches the pattern but is no date", { expires_at: "2026-13-45T12:00:00Z" }],
    ["an agent whose expires_at has text before its Z", { expires_at: "2026-11-06T12:00:00 never Z" }],
    ["an agent whose created_at is no date", { created_at: "not a date" }],
    ["an agent whose expires_at is a day SQLite would roll over", { expires_at: "2026-11-31T12:00:00.000Z" }],
    ["an agent whose expires_at has no milliseconds", { expires_at: "2026-11-06T12:00:00Z" }],
    ["an agent whose created_at is no toISOString instant", { created_at: "2026-11-05 12:00:00" }],
    ["an agent bearer whose identity is the token in plaintext", { identity: `gna_${"A".repeat(43)}` }],
    ["an agent bearer whose identity is upper-case hex", { identity: "B".repeat(64) }],
    ["an agent with read and propose", { rights: '["read","propose"]' }],
    ["an agent with propose only", { rights: '["propose"]' }],
    ["an agent with auth bearer", { auth: "bearer" }],
    ["an agent with auth access-service", { auth: "access-service" }],
    ["an agent with auth email", { auth: "email" }],
    ["a service with agent-bearer", { kind: "service", id: "service:9", expires_at: null }],
    ["a service with access-agent", { kind: "service", id: "service:9", auth: "access-agent", expires_at: null }],
    ["a service with expires_at", { kind: "service", id: "service:9", auth: "bearer" }],
    ["a person with expires_at", { kind: "person", id: "person:9", auth: "email", identity: "r@example.org" }],
    ["an unknown kind", { kind: "robot", id: "robot:9" }],
  ])("refuses %s", (_name, change) => {
    const db = upgraded();
    expect(() => insert(db, "grant", { ...agent, ...change })).toThrow(/CHECK constraint/);
  });
});
