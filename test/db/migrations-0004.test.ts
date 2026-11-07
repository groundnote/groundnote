import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { openConnection } from "../../src/db/connection.js";
import { latestVersion, migrate } from "../../src/db/migrate.js";
import { migration as m0001 } from "../../src/db/migrations/scope/0001-init.js";
import { migration as m0002 } from "../../src/db/migrations/scope/0002-graph.js";
import { migration as m0003 } from "../../src/db/migrations/scope/0003-lexical.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { closeStores, insert, jamieSource, ruleRow, seededScope, tempDir, version, type Stores } from "../support/db.js";

const AT = "2026-11-05T12:00:00Z";
const MAIL = "mail:<m1@example.org>";
const MANUAL = "manual:person:1";

type Row = Record<string, string | number | null>;

function personDecision(overrides: Row = {}): Row {
  return {
    rule_id: "acme-0001", version: 1, kind: "confirm", origin: "grant", decided_by: "person:1",
    decided_by_identity: "p@example.org", decided_at: AT, reason: null, new_version: 2, ...overrides,
  };
}

function classification(overrides: Row = {}): Row {
  return {
    rule_id: "acme-0001", version: 1, ruleset: "r1", mode: "autonomous", classes: "[]", exceptions: "[]",
    patterns: "[]", detector: "[]", sender: "external", sender_basis: "sender-jamie", model: null,
    outcome: "auto", reasons: "[]", basis: "mode-autonomous", classified_at: AT, ...overrides,
  };
}

function autoDecision(classificationId: number | bigint, overrides: Row = {}): Row {
  return {
    rule_id: "acme-0001", version: 1, kind: "confirm", origin: "auto", decided_by: "policy@r1",
    decided_by_identity: null, decided_at: AT, reason: null, new_version: 2, mode: "autonomous",
    classification_id: Number(classificationId), ...overrides,
  };
}

function confirmed(overrides: Row = {}): Row {
  return version({ version: 2, status: "confirmed", reason: "auto-adopted by policy@r1 (autonomous)", changed_by: "policy@r1", changed_at: AT, ...overrides });
}

function superseded(n: number, overrides: Row = {}): Row {
  return version({ version: n, status: "superseded", valid_until: "2026-11-05", reason: "wrong", changed_by: "service:1", changed_at: AT, ...overrides });
}

function mailSource(): Row {
  return {
    id: MAIL, kind: "mail", title: "Bank", occurred_at: "2026-03-12T09:00:00Z", sender: "a@example.org",
    thread: MAIL, link: null, excerpt: "Hello", fulltext_sha256: "b".repeat(64), fetched_at: AT, feeder: "service:1",
  };
}

function manualSource(): Row {
  return {
    id: MANUAL, kind: "manual", title: null, occurred_at: null, sender: null, thread: null, link: null,
    excerpt: null, fulltext_sha256: null, fetched_at: AT, feeder: "person:1",
  };
}

/** Rule `acme-<seq>` with version 1 proposed on `source`. */
function proposedRule(db: Db, seq: number, overrides: Row = {}): string {
  const id = `acme-${String(seq).padStart(4, "0")}`;
  insert(db, "rule", ruleRow(seq));
  insert(db, "rule_version", version({ rule_id: id, ...overrides }));
  return id;
}

function adopted(db: Db): number {
  const id = Number(insert(db, "classification", classification()).lastInsertRowid);
  insert(db, "rule_version", confirmed());
  insert(db, "decision", autoDecision(id));
  return id;
}

describe("migration 0004-approval", () => {
  it("migrates a 0003 file with decisions keeping ids, rows and sqlite_sequence", () => {
    const db = openConnection(`${tempDir()}/acme.sqlite`, { mustExist: false });
    migrate(db, [m0001, m0002, m0003], (v) => {
      db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, AT);
    });
    insert(db, "source", jamieSource());
    insert(db, "rule", ruleRow(1));
    insert(db, "rule_version", version());
    insert(db, "rule_version", version({ version: 2, status: "confirmed", reason: "ok" }));
    insert(db, "rule", ruleRow(2));
    insert(db, "rule_version", version({ rule_id: "acme-0002" }));
    insert(db, "rule_version", version({ rule_id: "acme-0002", version: 2, status: "rejected", reason: "wrong" }));
    const legacy = (row: Row): Row => Object.fromEntries(Object.entries(row).filter(([key]) => key !== "origin"));
    insert(db, "decision", legacy(personDecision()));
    insert(db, "decision", legacy(personDecision({ rule_id: "acme-0002", kind: "reject", reason: "wrong" })));
    insert(db, "decision", legacy(personDecision({ version: 2, kind: "review", new_version: null })));
    insert(db, "search_log", { id: "s1", at: AT, grant_id: "person:1", channel: "mcp", operation: "search", outcome: 200, cross_scope: 0, refs: "[]", terms: "[]", variants: "[]", stages: "[]" });
    insert(db, "feedback", { search_id: "s1", ref: "rule/acme-0001@2", verdict: "relevant", given_by: "person:1", given_at: AT });
    db.prepare("UPDATE sqlite_sequence SET seq = 7 WHERE name = 'decision'").run();
    db.prepare("UPDATE sqlite_sequence SET seq = 4 WHERE name = 'feedback'").run();
    const before = db.prepare("SELECT * FROM decision ORDER BY id").all() as Row[];
    const feedbackBefore = db.prepare("SELECT * FROM feedback ORDER BY id").all();

    const upTo4 = scopeMigrations.filter((m) => m.version <= 4);
    migrate(db, upTo4, () => {
      throw new Error("meta exists");
    });

    expect(latestVersion(upTo4)).toBe(4);
    expect(db.prepare("SELECT schema_version FROM meta").get()).toEqual({ schema_version: 4 });
    expect(db.prepare("SELECT * FROM decision ORDER BY id").all()).toEqual(
      before.map((row) => ({ ...row, origin: "grant", mode: null, classification_id: null })),
    );
    expect(db.prepare("SELECT * FROM feedback ORDER BY id").all()).toEqual(feedbackBefore);
    expect(db.prepare("SELECT name, seq FROM sqlite_sequence WHERE name IN ('decision','feedback') ORDER BY name").all()).toEqual([
      { name: "decision", seq: 7 },
      { name: "feedback", seq: 4 },
    ]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name GLOB '*_new'").all()).toEqual([]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect((db.pragma("foreign_key_list(feedback)") as { table: string }[]).map((r) => r.table)).toEqual(["search_log"]);
    expect(Number(insert(db, "decision", personDecision({ version: 2, kind: "review", new_version: null })).lastInsertRowid)).toBe(8);
    expect(() => db.prepare("UPDATE decision SET reason = 'x' WHERE id = 1").run()).toThrow(/append-only/);
    for (const operation of ["retract", "list_exceptions", "list_auto"]) {
      insert(db, "search_log", { id: operation, at: AT, grant_id: "person:1", channel: "api", operation, outcome: 200, cross_scope: 0, refs: "[]" });
    }
    db.close();
  });
});

describe("approval schema", () => {
  let stores: Stores | undefined;
  afterEach(() => {
    if (stores !== undefined) closeStores(stores);
    stores = undefined;
  });

  function scope(): Db {
    const seeded = seededScope();
    stores = seeded.stores;
    return seeded.db;
  }

  it("accepts an auto adoption backed by its auto classification", () => {
    const db = scope();
    adopted(db);
    expect(db.prepare("SELECT origin, decided_by, mode FROM decision").all()).toEqual([
      { origin: "auto", decided_by: "policy@r1", mode: "autonomous" },
    ]);
  });

  it("UPDATE and DELETE abort on classification, source_auth, secret_finding and decision", () => {
    const db = scope();
    insert(db, "source", mailSource());
    insert(db, "source_auth", { source_id: MAIL, from_address: "a@example.org", authentication_results: JSON.stringify(["mx.example.org; dmarc=pass header.from=example.org"]) });
    insert(db, "secret_finding", { source_id: MAIL, ruleset: "r1", patterns: '["sec-pem"]', grant_id: "service:1", channel: "api", found_at: AT });
    adopted(db);
    for (const [table, column] of [["classification", "basis"], ["source_auth", "from_address"], ["secret_finding", "ruleset"], ["decision", "reason"]] as const) {
      expect(() => db.prepare(`UPDATE ${table} SET ${column} = 'x'`).run(), table).toThrow(/append-only/);
      expect(() => db.prepare(`DELETE FROM ${table}`).run(), table).toThrow(/append-only/);
    }
  });

  it("source_auth accepts mail sources only", () => {
    const db = scope();
    expect(() =>
      insert(db, "source_auth", { source_id: "jamie:m1", from_address: "a@example.org", authentication_results: '["mx; dmarc=pass"]' }),
    ).toThrow(/auth-not-mail/);
  });

  describe("an auto decision aborts", () => {
    it("without a classification", () => {
      const db = scope();
      insert(db, "rule_version", confirmed());
      expect(() => insert(db, "decision", autoDecision(999))).toThrow(/auto-without-classification/);
    });

    it("with a review classification", () => {
      const db = scope();
      const id = insert(db, "classification", classification({ outcome: "review", reasons: '["mode"]', basis: "class-review:pricing" })).lastInsertRowid;
      insert(db, "rule_version", confirmed());
      expect(() => insert(db, "decision", autoDecision(id))).toThrow(/auto-without-classification/);
    });

    it("with the classification of another rule version or another mode", () => {
      const db = scope();
      const id = insert(db, "classification", classification()).lastInsertRowid;
      insert(db, "rule_version", confirmed());
      proposedRule(db, 2);
      insert(db, "rule_version", confirmed({ rule_id: "acme-0002" }));
      expect(() => insert(db, "decision", autoDecision(id, { rule_id: "acme-0002" }))).toThrow(/auto-without-classification/);
      expect(() => insert(db, "decision", autoDecision(id, { mode: "classified" }))).toThrow(/auto-without-classification/);
      expect(() => insert(db, "decision", autoDecision(id, { decided_by: "policy@r2" }))).toThrow(/auto-without-classification/);
    });

    it("twice for one classification", () => {
      const db = scope();
      const id = adopted(db);
      expect(() => insert(db, "decision", autoDecision(id))).toThrow(/UNIQUE constraint failed/);
    });

    it("on a manual source (the classification is refused already)", () => {
      const db = scope();
      insert(db, "source", manualSource());
      proposedRule(db, 2, { source_id: MANUAL, timestamp_s: null, quote: "x" });
      expect(() => insert(db, "classification", classification({ rule_id: "acme-0002", sender: "none", sender_basis: "sender-manual" }))).toThrow(
        /auto-unchecked-quote/,
      );
      insert(db, "rule_version", confirmed({ rule_id: "acme-0002", source_id: MANUAL, timestamp_s: null, quote: "x" }));
      expect(() => insert(db, "decision", autoDecision(1, { rule_id: "acme-0002" }))).toThrow(/auto-/);
    });

    it("with changed content", () => {
      const db = scope();
      const id = insert(db, "classification", classification()).lastInsertRowid;
      insert(db, "rule_version", confirmed({ statement: "Ask for the delivery time before ordering any hooks." }));
      expect(() => insert(db, "decision", autoDecision(id))).toThrow(/auto-changed-content/);
    });

    it("with supersedes, on the proposal or on the confirmed version", () => {
      const db = scope();
      proposedRule(db, 2, { supersedes: "acme-0001" });
      expect(() => insert(db, "classification", classification({ rule_id: "acme-0002" }))).toThrow(/auto-supersedes/);
      const id = insert(db, "classification", classification()).lastInsertRowid;
      insert(db, "rule_version", confirmed({ supersedes: "acme-0002" }));
      expect(() => insert(db, "decision", autoDecision(id))).toThrow(/auto-changed-content/);
    });
  });

  describe("retract", () => {
    it("is accepted after the policy's adoption", () => {
      const db = scope();
      adopted(db);
      insert(db, "rule_version", superseded(3));
      insert(db, "decision", personDecision({ version: 2, kind: "retract", decided_by: "service:1", decided_by_identity: null, reason: "wrong", new_version: 3 }));
      expect(db.prepare("SELECT kind, origin FROM decision ORDER BY id").all()).toEqual([
        { kind: "confirm", origin: "auto" },
        { kind: "retract", origin: "grant" },
      ]);
    });

    it("aborts not-auto-adopted after a person confirm", () => {
      const db = scope();
      insert(db, "rule_version", confirmed({ changed_by: "person:1", reason: "ok" }));
      insert(db, "decision", personDecision());
      insert(db, "rule_version", superseded(3));
      expect(() => insert(db, "decision", personDecision({ version: 2, kind: "retract", reason: "wrong", new_version: 3 }))).toThrow(/not-auto-adopted/);
    });

    it("aborts not-auto-adopted after a person review of the adoption", () => {
      const db = scope();
      adopted(db);
      insert(db, "decision", personDecision({ version: 2, kind: "review", new_version: null }));
      insert(db, "rule_version", superseded(3));
      expect(() => insert(db, "decision", personDecision({ version: 2, kind: "retract", reason: "wrong", new_version: 3 }))).toThrow(/not-auto-adopted/);
    });

    it("aborts invalid-transition without a superseded new version", () => {
      const db = scope();
      adopted(db);
      expect(() => insert(db, "decision", personDecision({ version: 1, kind: "retract", reason: "wrong", new_version: 2 }))).toThrow(/invalid-transition/);
    });
  });

  describe("decision CHECKs abort", () => {
    it("an auto decision with an identity", () => {
      const db = scope();
      const id = insert(db, "classification", classification()).lastInsertRowid;
      insert(db, "rule_version", confirmed());
      expect(() => insert(db, "decision", autoDecision(id, { decided_by_identity: "p@example.org" }))).toThrow(/CHECK constraint/);
    });

    it("a service grant on confirm", () => {
      const db = scope();
      insert(db, "rule_version", confirmed({ changed_by: "service:1", reason: "ok" }));
      expect(() => insert(db, "decision", personDecision({ decided_by: "service:1", decided_by_identity: null }))).toThrow(/CHECK constraint/);
    });

    it("a grant decision named like the policy, or with a mode", () => {
      const db = scope();
      const id = insert(db, "classification", classification()).lastInsertRowid;
      insert(db, "rule_version", confirmed());
      expect(() => insert(db, "decision", personDecision({ decided_by: "policy@r1", decided_by_identity: null }))).toThrow(/CHECK constraint/);
      expect(() => insert(db, "decision", personDecision({ mode: "autonomous", classification_id: Number(id) }))).toThrow(/CHECK constraint/);
    });
  });

  it("a classification row is refused with a model verdict or an auto outcome carrying reasons", () => {
    const db = scope();
    expect(() => insert(db, "classification", classification({ model: "x" }))).toThrow(/CHECK constraint/);
    expect(() => insert(db, "classification", classification({ reasons: '["mode"]' }))).toThrow(/CHECK constraint/);
    expect(() => insert(db, "classification", classification({ mode: "manual" }))).toThrow(/CHECK constraint/);
    expect(() => insert(db, "classification", classification({ outcome: "review", reasons: "[]" }))).toThrow(/CHECK constraint/);
  });
});
