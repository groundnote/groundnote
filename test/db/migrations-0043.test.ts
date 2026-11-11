import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { latestVersion, migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { insert, tempDir } from "../support/db.js";

const AT = "2026-11-10T00:00:00Z";
let db: Db;

function row(seq: number, target: string, verdict: string): Parameters<typeof insert>[2] {
  return { seq, id: `acme-r${String(seq).padStart(4, "0")}`, target, verdict, decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT, reason: verdict === "confirm" ? null : "nein", new_version: null };
}

/** A file as version 42 left it, with a confirmed entity version and a rejected link. Invented data. */
beforeEach(() => {
  db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(
    db,
    scopeMigrations.filter((m) => m.version <= 42),
    (v) => {
      db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, AT);
    },
  );
  insert(db, "review", row(1, "entity/acme-e0001@1", "confirm"));
  insert(db, "review", row(2, "link/acme-l0001", "reject"));
  migrate(db, scopeMigrations, () => {
    throw new Error("meta exists");
  });
});
afterEach(() => {
  db.close();
});

describe("migration 0043 on a version-42 file with reviews (architecture.md §16.4, §16.13 3a)", () => {
  it("keeps every stored review with via null", () => {
    expect(schemaVersion(db)).toBe(latestVersion(scopeMigrations));
    expect(db.prepare("SELECT seq, target, verdict, via FROM review ORDER BY seq").all()).toEqual([
      { seq: 1, target: "entity/acme-e0001@1", verdict: "confirm", via: null },
      { seq: 2, target: "link/acme-l0001", verdict: "reject", via: null },
    ]);
  });

  it("admits one single confirm after an old confirm, nothing after an old reject, and no new row without via", () => {
    expect(() => insert(db, "review", row(3, "entity/acme-e0002@1", "confirm"))).toThrow(/review-via-missing/);
    expect(() => insert(db, "review", { ...row(3, "entity/acme-e0001@1", "confirm"), via: "bulk" })).toThrow(/already-decided/);
    insert(db, "review", { ...row(3, "entity/acme-e0001@1", "confirm"), via: "single" });
    expect(() => insert(db, "review", { ...row(4, "entity/acme-e0001@1", "confirm"), via: "single" })).toThrow(/already-decided|UNIQUE/);
    expect(() => insert(db, "review", { ...row(4, "link/acme-l0001", "confirm"), via: "single" })).toThrow(/already-decided/);
  });
});
