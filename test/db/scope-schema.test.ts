import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import Database from "better-sqlite3";
import { lexicalIndex, reindexRule } from "../../src/db/fts.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { LEXICAL_SCHEMA, PASSAGE_LEXICAL_SCHEMA } from "../../src/search/lexical/schema.js";
import {
  closeStores,
  insert,
  jamieSource,
  ruleRow,
  seededScope,
  version,
  type Stores,
} from "../support/db.js";

let current: Stores | undefined;

function setup(): Db {
  const { stores, db } = seededScope();
  current = stores;
  return db;
}

afterEach(() => {
  if (current !== undefined) closeStores(current);
  current = undefined;
});

const confirmed = (n: number, extra: Record<string, string | number | null> = {}) =>
  version({ version: n, status: "confirmed", reason: "confirmed in test", ...extra });

describe("append-only tables", () => {
  function fullScope(): Db {
    const db = setup();
    insert(db, "source_segment", { source_id: "jamie:m1", n: 1, start_s: 100, speaker: "A", text: "hello" });
    insert(db, "source_attachment", {
      source_id: "jamie:m1",
      n: 1,
      filename: "a.pdf",
      media_type: "application/pdf",
      size: null,
      external: null,
      text: null,
      text_origin: "none",
    });
    insert(db, "rule_version", confirmed(2));
    insert(db, "decision", {
      origin: "grant",
      rule_id: "acme-0001",
      version: 1,
      kind: "confirm",
      decided_by: "person:1",
      decided_by_identity: "p@example.org",
      decided_at: "2026-03-13T10:00:00Z",
      reason: null,
      new_version: 2,
    });
    return db;
  }

  const TEXT_COLUMN: Record<string, string> = {
    rule: "created_by",
    rule_version: "reason",
    decision: "reason",
    source: "title",
    source_attachment: "filename",
    source_segment: "text",
  };

  it.each(Object.entries(TEXT_COLUMN))(
    "%s rejects UPDATE and DELETE",
    (table, column) => {
      const db = fullScope();
      expect(() => db.prepare(`UPDATE ${table} SET ${column} = 'changed'`).run()).toThrow(/append-only/);
      expect(() => db.prepare(`DELETE FROM ${table}`).run()).toThrow(/append-only/);
    },
  );

  it("meta keeps scope and created_at but may raise schema_version", () => {
    const db = setup();
    expect(() => db.prepare("UPDATE meta SET scope = 'beta'").run()).toThrow(/append-only/);
    expect(() => db.prepare("UPDATE meta SET created_at = 'x'").run()).toThrow(/append-only/);
    expect(() => db.prepare("DELETE FROM meta").run()).toThrow(/append-only/);
  });
});

describe("rule_version transitions", () => {
  it("rejects a version gap", () => {
    const db = setup();
    expect(() => insert(db, "rule_version", confirmed(3))).toThrow(/version-gap/);
  });

  it("rejects a first version other than proposed", () => {
    const db = setup();
    insert(db, "rule", ruleRow(2));
    expect(() => insert(db, "rule_version", version({ rule_id: "acme-0002", status: "confirmed" }))).toThrow(
      /invalid-transition/,
    );
  });

  it("rejects proposed after version 1", () => {
    const db = setup();
    expect(() => insert(db, "rule_version", version({ version: 2 }))).toThrow(/invalid-transition/);
  });

  it("rejects rejected after confirmed and superseded after proposed", () => {
    const db = setup();
    expect(() =>
      insert(db, "rule_version", version({ version: 2, status: "superseded", valid_until: "2026-04-01" })),
    ).toThrow(/invalid-transition/);
    insert(db, "rule_version", confirmed(2));
    expect(() => insert(db, "rule_version", version({ version: 3, status: "rejected" }))).toThrow(
      /invalid-transition/,
    );
  });

  it("allows proposed -> confirmed -> confirmed -> superseded", () => {
    const db = setup();
    insert(db, "rule_version", confirmed(2));
    insert(db, "rule_version", confirmed(3, { statement: "Ask for delivery time before ordering any hooks." }));
    insert(db, "rule_version", version({ version: 4, status: "superseded", valid_until: "2026-06-01" }));
    const row = db.prepare("SELECT version, status FROM current_version WHERE rule_id = 'acme-0001'").get();
    expect(row).toEqual({ version: 4, status: "superseded" });
  });

  it("rejects any version after a terminal state", () => {
    const db = setup();
    insert(db, "rule_version", version({ version: 2, status: "rejected" }));
    expect(() => insert(db, "rule_version", confirmed(3))).toThrow(/terminal-state/);

    insert(db, "rule", ruleRow(2));
    insert(db, "rule_version", version({ rule_id: "acme-0002" }));
    insert(db, "rule_version", confirmed(2, { rule_id: "acme-0002" }));
    insert(db, "rule_version", version({ rule_id: "acme-0002", version: 3, status: "superseded", valid_until: "2026-05-01" }));
    expect(() => insert(db, "rule_version", confirmed(4, { rule_id: "acme-0002" }))).toThrow(/terminal-state/);
  });

  it.each([
    ["quote", { quote: "a different quote that is long enough" }],
    ["timestamp_s", { timestamp_s: 121 }],
    ["source_link", { source_link: "https://example.org/m1" }],
    ["source_id", { source_id: "jamie:m2" }],
  ])("rejects a changed %s (source-immutable)", (_field, change) => {
    const db = setup();
    insert(db, "source", jamieSource({ id: "jamie:m2" }));
    expect(() => insert(db, "rule_version", confirmed(2, change))).toThrow(/source-immutable/);
  });
});

describe("CHECK constraints", () => {
  it.each([
    ["statement too short", { statement: "short" }],
    ["statement too long", { statement: "x".repeat(501) }],
    ["unknown kind", { kind: "hint" }],
    ["valid_until without superseded", { valid_until: "2026-12-31" }],
    ["superseded_by without superseded", { superseded_by: "acme-0001" }],
    ["supersedes itself", { supersedes: "acme-0002" }],
    ["jamie without timestamp", { timestamp_s: null }],
    ["negative timestamp", { timestamp_s: -1 }],
    ["jamie quote under 20 chars", { quote: "zu kurz" }],
    ["relations not an array", { relations: '{"kind":"product"}' }],
    ["relations not json", { relations: "product" }],
    ["more than 30 keywords", { keywords: JSON.stringify(Array.from({ length: 31 }, (_, i) => `k${String(i)}`)) }],
    ["said_at with offset", { said_at: "2026-03-12T09:02:00+01:00" }],
    ["valid_from not a day", { valid_from: "12.03.2026" }],
    ["blank reason", { reason: "   " }],
    ["changed_at without Z", { changed_at: "2026-03-12 10:00:00" }],
  ])("rule_version: %s", (_name, change) => {
    const db = setup();
    insert(db, "rule", ruleRow(2));
    expect(() => insert(db, "rule_version", version({ rule_id: "acme-0002", ...change }))).toThrow(/CHECK constraint/);
  });

  it("rule_version: unknown status", () => {
    const db = setup();
    expect(() => insert(db, "rule_version", version({ version: 2, status: "draft" }))).toThrow(/CHECK constraint/);
  });

  it("rule_version: valid_until before valid_from", () => {
    const db = setup();
    insert(db, "rule_version", confirmed(2));
    expect(() =>
      insert(db, "rule_version", version({ version: 3, status: "superseded", valid_until: "2026-03-11" })),
    ).toThrow(/CHECK constraint/);
  });

  it("rule_version: a manual source allows a one-character quote and no timestamp", () => {
    const db = setup();
    insert(db, "source", {
      id: "manual:person:1",
      kind: "manual",
      title: null,
      occurred_at: null,
      sender: null,
      thread: null,
      link: null,
      excerpt: null,
      fulltext_sha256: null,
      fetched_at: "2026-03-12T10:00:00Z",
      feeder: "person:1",
    });
    insert(db, "rule", ruleRow(2));
    insert(db, "rule_version", version({ rule_id: "acme-0002", source_id: "manual:person:1", quote: "x", timestamp_s: null }));
  });

  it.each([
    ["id prefix differs from kind", { id: "mail:<a@b>", kind: "jamie" }],
    ["mail without excerpt", { id: "mail:<a@b>", kind: "mail", excerpt: null }],
    ["jamie with excerpt", { excerpt: "text" }],
    ["thread on jamie", { thread: "mail:<root@b>" }],
    ["manual with fulltext hash", { id: "manual:person:1", kind: "manual", title: null, occurred_at: null }],
    ["jamie without hash", { fulltext_sha256: null }],
    ["jamie without title", { title: null }],
    ["occurred_at without Z", { occurred_at: "2026-03-12T09:00:00" }],
    ["unknown kind", { id: "fax:1", kind: "fax" }],
  ])("source: %s", (_name, change) => {
    const db = setup();
    expect(() => insert(db, "source", jamieSource({ id: "jamie:m9", ...change }))).toThrow(/CHECK constraint/);
  });

  it("source_attachment: text_origin must match text and numbering is contiguous", () => {
    const db = setup();
    const attachment = {
      source_id: "jamie:m1",
      n: 1,
      filename: "a.pdf",
      media_type: "application/pdf",
      size: 10,
      external: null,
      text: "read text",
      text_origin: "none",
    };
    expect(() => insert(db, "source_attachment", attachment)).toThrow(/CHECK constraint/);
    expect(() => insert(db, "source_attachment", { ...attachment, text: null, text_origin: "ocr" })).toThrow(
      /CHECK constraint/,
    );
    expect(() => insert(db, "source_attachment", { ...attachment, size: -1, text_origin: "ocr" })).toThrow(
      /CHECK constraint/,
    );
    expect(() => insert(db, "source_attachment", { ...attachment, n: 2, text_origin: "ocr" })).toThrow(
      /attachment-gap/,
    );
    insert(db, "source_attachment", { ...attachment, text_origin: "ocr" });
    insert(db, "source_attachment", { ...attachment, n: 2, text: null, text_origin: "none" });
  });

  it("source_segment: n >= 1, start_s >= 0, text not empty", () => {
    const db = setup();
    const segment = { source_id: "jamie:m1", n: 1, start_s: 0, speaker: null, text: "hello" };
    expect(() => insert(db, "source_segment", { ...segment, n: 0 })).toThrow(/CHECK constraint/);
    expect(() => insert(db, "source_segment", { ...segment, start_s: -1 })).toThrow(/CHECK constraint/);
    expect(() => insert(db, "source_segment", { ...segment, text: "" })).toThrow(/CHECK constraint/);
    insert(db, "source_segment", segment);
  });

  it.each([
    ["reject without reason", { kind: "reject", reason: " " }],
    ["revoke without reason", { kind: "revoke", reason: null }],
    ["decided by a service", { decided_by: "service:2" }],
    ["new_version not above version", { new_version: 1 }],
    ["confirm without new_version", { new_version: null }],
    ["unknown kind", { kind: "approve" }],
  ])("decision: %s", (_name, change) => {
    const db = setup();
    insert(db, "rule_version", confirmed(2));
    expect(() =>
      insert(db, "decision", {
        origin: "grant",
        rule_id: "acme-0001",
        version: 1,
        kind: "confirm",
        decided_by: "person:1",
        decided_by_identity: "p@example.org",
        decided_at: "2026-03-13T10:00:00Z",
        reason: null,
        new_version: 2,
        ...change,
      }),
    ).toThrow(/CHECK constraint/);
  });
});

describe("rule ids", () => {
  it.each(["beta-0001", "acme-001", "acme-00a1", "acme0001", "acmex-0001"])("rejects %s", (id) => {
    const db = setup();
    expect(() => insert(db, "rule", { ...ruleRow(2), id })).toThrow(/rule-id-not-in-scope/);
  });

  it("accepts ids with more than four digits", () => {
    const db = setup();
    insert(db, "rule", { ...ruleRow(12345), id: "acme-12345" });
  });
});

describe("reindexRule", () => {
  const match = (db: Db, table: string, query: string): number[] =>
    (db.prepare(`SELECT rowid FROM ${table} WHERE ${table} MATCH ?`).all(query) as { rowid: number }[]).map(
      (r) => r.rowid,
    );

  it("indexes the current version and drops rejected rules", () => {
    const db = setup();
    reindexRule(db, "acme-0001", DEFAULT_OPTIONS);
    expect(match(db, "rule_fts", "haken")).toEqual([1]);
    expect(match(db, "rule_fts", "relations:9005")).toEqual([1]);

    insert(db, "rule_version", confirmed(2, { keywords: JSON.stringify(["tiefschwarz"]) }));
    reindexRule(db, "acme-0001", DEFAULT_OPTIONS);
    expect(match(db, "rule_fts", "keywords:tiefschwarz")).toEqual([1]);
    expect(match(db, "rule_fts", "keywords:lieferzeit")).toEqual([]);

    insert(db, "rule", ruleRow(2));
    insert(db, "rule_version", version({ rule_id: "acme-0002", statement: "Never order hooks without a lead time." }));
    reindexRule(db, "acme-0002", DEFAULT_OPTIONS);
    insert(db, "rule_version", version({ rule_id: "acme-0002", version: 2, status: "rejected" }));
    reindexRule(db, "acme-0002", DEFAULT_OPTIONS);
    expect(match(db, "rule_fts", "statement:never")).toEqual([]);
  });

  it("removes diacritics", () => {
    const db = setup();
    reindexRule(db, "acme-0001", DEFAULT_OPTIONS);
    expect(match(db, "rule_fts", "quote:mussen")).toEqual([1]);
  });

  it("keeps the lexical tables in step and never indexes a rejected rule", () => {
    const db = setup();
    reindexRule(db, "acme-0001", DEFAULT_OPTIONS);
    const seqs = (): number[] => (db.prepare("SELECT seq FROM lex_doc ORDER BY seq").pluck().all() as number[]);
    expect(seqs()).toEqual([1]);
    expect(lexicalIndex(db, DEFAULT_OPTIONS).search({ text: "haken", today: "2026-10-01", includeProposals: true }).candidates.map((c) => c.seq)).toEqual([1]);

    insert(db, "rule", ruleRow(2));
    insert(db, "rule_version", version({ rule_id: "acme-0002", statement: "Never order hooks without a lead time." }));
    reindexRule(db, "acme-0002", DEFAULT_OPTIONS);
    insert(db, "rule_version", version({ rule_id: "acme-0002", version: 2, status: "rejected" }));
    reindexRule(db, "acme-0002", DEFAULT_OPTIONS);
    expect(seqs()).toEqual([1]);
    expect(match(db, "lex_word", "never")).toEqual([]);
  });

  it("fills the lexical tables of a file whose rules predate migration 0003", () => {
    const db = setup();
    reindexRule(db, "acme-0001", DEFAULT_OPTIONS);
    db.exec("DELETE FROM lex_word; DELETE FROM lex_stem; DELETE FROM lex_doc; DELETE FROM lex_meta;");
    const fresh = new Database(db.name);
    try {
      expect(lexicalIndex(fresh, DEFAULT_OPTIONS).search({ text: "haken", today: "2026-10-01", includeProposals: true }).candidates.map((c) => c.seq)).toEqual([1]);
    } finally {
      fresh.close();
    }
  });

  it("migration 0032 creates exactly the tables of PASSAGE_LEXICAL_SCHEMA", () => {
    const db = setup();
    const lexTables = (d: Db): unknown[] =>
      d.prepare("SELECT type, name, sql FROM sqlite_master WHERE name LIKE 'lex\\_passage\\_%' ESCAPE '\\' AND sql IS NOT NULL ORDER BY name").all();
    const reference = new Database(":memory:");
    try {
      reference.exec(PASSAGE_LEXICAL_SCHEMA);
      const normalize = (rows: unknown[]): unknown[] => (rows as { sql: string }[]).map((r) => ({ ...r, sql: r.sql.replace(/IF NOT EXISTS /g, "").replace(/\s+/g, " ") }));
      expect(normalize(lexTables(db))).toEqual(normalize(lexTables(reference)));
      expect(lexTables(db)).not.toEqual([]);
    } finally {
      reference.close();
    }
  });

  it("migration 0003 creates exactly the tables of LEXICAL_SCHEMA", () => {
    const db = setup();
    const lexTables = (d: Db): unknown[] =>
      d.prepare("SELECT type, name, sql FROM sqlite_master WHERE name LIKE 'lex\\_%' ESCAPE '\\' AND name NOT LIKE 'lex\\_passage\\_%' ESCAPE '\\' AND sql IS NOT NULL ORDER BY name").all();
    const reference = new Database(":memory:");
    try {
      reference.exec(LEXICAL_SCHEMA);
      expect(lexTables(db)).toEqual(lexTables(reference));
      expect(lexTables(db)).not.toEqual([]);
    } finally {
      reference.close();
    }
  });

  it("throws for an unknown rule", () => {
    const db = setup();
    expect(() => {
      reindexRule(db, "acme-0099", DEFAULT_OPTIONS);
    }).toThrow(/no version/);
  });
});

describe("migration 0030: expiry of untouched proposals (D393)", () => {
  const proposed = (db: Db): void => {
    insert(db, "rule", ruleRow(2));
    insert(db, "rule_version", version({ rule_id: "acme-0002", status: "proposed" }));
  };
  const expiry = (db: Db, ruleId = "acme-0002", v = 1) =>
    db.prepare("INSERT INTO proposal_expiry (rule_id, version, expired_at, ttl_days) VALUES (?, ?, '2026-11-20T00:00:00.000Z', 14)").run(ruleId, v);
  const restore = (db: Db, seq: number | bigint) =>
    db.prepare("INSERT INTO proposal_restore (expiry_seq, restored_by, restored_by_identity, restored_at) VALUES (?, 'person:1', 'anna@example.org', '2026-11-21T00:00:00.000Z')").run(seq);
  const open = (db: Db): unknown[] => db.prepare("SELECT rule_id FROM open_proposal ORDER BY rule_id").pluck().all();

  it("an expiry row takes the proposal out of open_proposal, a restore row brings it back; both stay append-only", () => {
    const db = setup();
    proposed(db);
    expect(open(db)).toContain("acme-0002");
    const { lastInsertRowid } = expiry(db);
    expect(open(db)).not.toContain("acme-0002");
    expect(db.prepare("SELECT rule_id FROM expired_proposal").pluck().all()).toEqual(["acme-0002"]);
    expect(() => expiry(db)).toThrow(/proposal-not-open/);
    restore(db, lastInsertRowid);
    expect(open(db)).toContain("acme-0002");
    expect(() => restore(db, lastInsertRowid)).toThrow();
    expect(() => db.prepare("UPDATE proposal_expiry SET ttl_days = 3").run()).toThrow(/append-only/);
    expect(() => db.prepare("UPDATE proposal_restore SET restored_at = restored_at").run()).toThrow(/append-only/);
    expect(() => db.prepare("DELETE FROM proposal_restore").run()).toThrow(/append-only/);
    expect(() => db.prepare("DELETE FROM proposal_expiry").run()).toThrow(/append-only/);
  });

  it("refuses an expiry of a confirmed rule, of an older version and a restore of nothing expired", () => {
    const db = setup();
    insert(db, "rule_version", confirmed(2));
    expect(() => expiry(db, "acme-0001", 2)).toThrow(/proposal-not-open/);
    proposed(db);
    expect(() => expiry(db, "acme-0002", 2)).toThrow(/proposal-not-open/);
    expect(() => restore(db, 99)).toThrow(/proposal-not-expired/);
  });

  it("a replacement needs an expired proposal, holds once per rule, keeps it out of open_proposal and refuses its restore; append-only", () => {
    const db = setup();
    proposed(db);
    insert(db, "rule", ruleRow(3));
    insert(db, "rule_version", version({ rule_id: "acme-0003", status: "proposed" }));
    const replace = (ruleId = "acme-0002", by = "acme-0003") =>
      db.prepare("INSERT INTO proposal_replaced (rule_id, version, by_rule_id, cause, replaced_at) VALUES (?, 1, ?, 'expired', '2026-11-22T00:00:00.000Z')").run(ruleId, by);
    expect(() => replace()).toThrow(/proposal-not-expired/);
    const { lastInsertRowid } = expiry(db);
    expect(() => replace("acme-0002", "acme-0002")).toThrow(/CHECK/);
    replace();
    expect(() => replace()).toThrow(/UNIQUE/);
    expect(open(db)).toContain("acme-0003");
    expect(open(db)).not.toContain("acme-0002");
    expect(db.prepare("SELECT rule_id FROM expired_proposal").pluck().all()).toEqual(["acme-0002"]);
    expect(() => restore(db, lastInsertRowid)).toThrow(/proposal-replaced/);
    expect(() => db.prepare("UPDATE proposal_replaced SET replaced_at = replaced_at").run()).toThrow(/append-only/);
    expect(() => db.prepare("DELETE FROM proposal_replaced").run()).toThrow(/append-only/);
  });
});

