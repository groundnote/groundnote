import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { latestVersion, migrate, schemaVersion } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { insert, tempDir } from "../support/db.js";

const AT = "2026-11-11T09:00:00Z";
const JUDGEMENTS = "SELECT * FROM auto_sample_judgement ORDER BY seq";

let db: Db;

/** A file as version 70 left it: two sampled items, one judged by D479 without a run. Invented data. */
beforeEach(() => {
  db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(
    db,
    scopeMigrations.filter((m) => m.version <= 70),
    (v) => {
      db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, AT);
    },
  );
  db.pragma("foreign_keys = OFF");
  insert(db, "auto_sample_judgement", { sample_id: 1, rule_id: "acme-0001", source_version: 1, verdict: "right", reason: "stated", judged_at: AT });
  db.pragma("foreign_keys = ON");
});
afterEach(() => {
  db.close();
});

const judge = (run: string | null, rule = "acme-0002", verdict = "failed", reason = "judge-failed"): void => {
  insert(db, "auto_sample_judgement", { run, sample_id: 1, rule_id: rule, source_version: 1, verdict, reason, judged_at: AT });
};

describe("migration 0071 (D490, external sample judge)", () => {
  it("keeps every judgement with run NULL, keeps the append-only triggers, and refuses a second row of the same run and item", () => {
    const before = db.prepare(JUDGEMENTS).all() as Record<string, unknown>[];
    migrate(db, scopeMigrations, () => {
      throw new Error("meta exists");
    });
    expect(schemaVersion(db)).toBe(latestVersion(scopeMigrations));
    expect(db.prepare(JUDGEMENTS).all()).toEqual(before.map((row) => ({ ...row, run: null })));
    db.pragma("foreign_keys = OFF");
    judge("run-aaaa-0001");
    judge("run-bbbb-0002");
    judge(null);
    judge(null);
    expect(() => {
      judge("run-aaaa-0001");
    }).toThrow(/UNIQUE/);
    for (const run of ["short", "x".repeat(65), "run with blank", "run/slash-01"]) {
      expect(() => {
        judge(run);
      }, run).toThrow(/CHECK/);
    }
    expect(() => db.prepare("UPDATE auto_sample_judgement SET run = 'run-cccc-0003'").run()).toThrow(/append-only/);
    expect(() => db.prepare("DELETE FROM auto_sample_judgement").run()).toThrow(/append-only/);
  });
});
