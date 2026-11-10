import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { appendOnlyTables } from "../../src/backup/inspect.js";
import { openConnection, type Db } from "../../src/db/connection.js";
import { latestVersion, migrate, schemaVersion, type Migration } from "../../src/db/migrate.js";
import { FEEDER_REDACTION_COLUMNS } from "../../src/db/migrations/scope/0008-feeders.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { EXPORTED_TABLES, exportedTables } from "../../src/export/export.js";
import { insert, jamieSource, ruleRow, tempDir, version } from "../support/db.js";

const AT = "2026-11-06T00:00:00Z";
const MAIL = "mail:<m1@example.org>";
const SEVEN = ["source_version", "source_version_segment", "source_version_attachment", "source_participant", "source_event", "rule_source_check", "source_lane"];
const CONTENT = FEEDER_REDACTION_COLUMNS.map((t) => t.table);
const M = "[redacted, see tombstone]";

type Row = Record<string, string | number | null>;

const beforeFeeders = scopeMigrations.filter((m) => m.version <= 7);

function open(list: readonly Migration[] = beforeFeeders): Db {
  const db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(db, list, (v) => {
    db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, AT);
  });
  return db;
}

function toLatest(db: Db): void {
  migrate(db, scopeMigrations, () => {
    throw new Error("meta exists");
  });
}

/** Up to 0034: 0035 makes `source_version.title` nullable (D412); from there `redaction-columns.ts` holds the rule (test/db/redaction-schema.test.ts). */
function toBeforeMailTitle(db: Db): void {
  migrate(db, scopeMigrations.filter((m) => m.version < 35), () => {
    throw new Error("meta exists");
  });
}

/** Real data at version 5, with a hole in the rowids and rows in every child of `source`. */
function seed(db: Db): void {
  insert(db, "source", jamieSource());
  db.prepare(
    `INSERT INTO source (rowid, id, kind, title, occurred_at, sender, thread, link, excerpt, fulltext_sha256, fetched_at, feeder)
     VALUES (17, ?, 'mail', 'Lieferzeit', '2026-03-12T09:00:00Z', 'einkauf@example.org', ?, NULL, 'Bitte immer die Lieferzeit der Haken abfragen.', ?, ?, 'service:1')`,
  ).run(MAIL, MAIL, "b".repeat(64), AT);
  insert(db, "source", { id: "manual:person:1", kind: "manual", title: null, occurred_at: null, sender: null, thread: null, link: null, excerpt: null, fulltext_sha256: null, fetched_at: AT, feeder: "person:1" });
  insert(db, "source_segment", { source_id: "jamie:m1", n: 1, start_s: 0, speaker: "Anna", text: "Guten Morgen" });
  insert(db, "source_attachment", { source_id: MAIL, n: 1, filename: "liste.pdf", media_type: "application/pdf", size: 5, external: null, text: "Liste", text_origin: "ocr" });
  insert(db, "source_auth", { source_id: MAIL, from_address: "einkauf@example.org", authentication_results: '["mx.example.org; dmarc=pass"]' });
  insert(db, "rule", ruleRow(1));
  insert(db, "rule", ruleRow(2));
  insert(db, "rule_version", version());
  insert(db, "rule_version", version({ rule_id: "acme-0002" }));
  insert(db, "link", { seq: 1, id: "acme-l0001", from_ref: `source/${MAIL}`, to_ref: "source/jamie:m1", type: "same_as", origin: "deterministic", confidence: null, reason: null, evidence: "x", valid_from: AT, valid_to: null, created_at: AT, created_by: "code" });
}

const SNAPSHOT_TABLES = ["source", "source_segment", "source_attachment", "source_auth", "rule_version", "link"];

const LATER_COLUMNS = new Set(["expires_on", "details", "reading", "heading_path", "follows_proposal"]);

function snapshot(db: Db): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = { source_rowids: db.prepare("SELECT rowid AS r, id FROM source ORDER BY rowid").all() };
  for (const table of SNAPSHOT_TABLES) {
    // Later migrations add these columns to the rows they leave unchanged.
    out[table] = (db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all() as Row[]).map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => !LATER_COLUMNS.has(key))));
  }
  return out;
}

function schemaDump(db: Db): unknown[] {
  return db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
}

function storedTrigger(db: Db, name: string): string {
  return (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name) as { sql: string }).sql;
}

function rewriteTrigger(db: Db, name: string, change: (sql: string) => string): void {
  const before = storedTrigger(db, name);
  const after = change(before);
  expect(after).not.toBe(before);
  db.exec(`DROP TRIGGER ${name}; ${after};`);
}

describe("0008: the rebuild of source", () => {
  it("migrates real data on better-sqlite3 with equal rows and rowids, no foreign-key violation", () => {
    const db = open();
    seed(db);
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    const before = snapshot(db);
    toLatest(db);
    expect(schemaVersion(db)).toBe(latestVersion(scopeMigrations));
    expect(snapshot(db)).toEqual(before);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'source_rebuild'").get()).toBeUndefined();
  });

  it("accepts the kind chat afterwards, and still refuses an unknown kind", () => {
    const db = open();
    toLatest(db);
    const chat = { ...jamieSource(), id: "chat:19:abc@thread.v2:1", kind: "chat" };
    expect(insert(db, "source", chat).changes).toBe(1);
    expect(() => insert(db, "source", { ...jamieSource(), id: "fax:1", kind: "fax" })).toThrow(/CHECK/);
  });

  it("keeps the guards of earlier migrations and they fire", () => {
    const db = open();
    seed(db);
    toLatest(db);
    expect(() => db.prepare("UPDATE source SET title = 'x'").run()).toThrow("append-only");
    expect(() => db.prepare("DELETE FROM source").run()).toThrow("append-only");
    const link = { seq: 2, id: "acme-l0002", from_ref: "source/jamie:unknown", to_ref: "source/jamie:m1", type: "same_as", origin: "deterministic", confidence: null, reason: null, evidence: "x", valid_from: AT, valid_to: null, created_at: AT, created_by: "code" };
    expect(() => insert(db, "link", link)).toThrow();
    expect(() => insert(db, "source_auth", { source_id: "jamie:m1", from_address: "a@example.org", authentication_results: '["x"]' })).toThrow("auth-not-mail");
    expect(() => insert(db, "source_segment", { source_id: "jamie:missing", n: 1, start_s: 0, speaker: null, text: "x" })).toThrow(/FOREIGN KEY/);
  });

  it("a foreign trigger and index on source, and a trigger elsewhere naming source, survive and fire", () => {
    const db = open();
    seed(db);
    db.exec(`
      CREATE TABLE probe_log (id TEXT);
      CREATE TRIGGER probe_on_source AFTER INSERT ON source BEGIN INSERT INTO probe_log VALUES (NEW.id); END;
      CREATE INDEX probe_index ON source(feeder);
      CREATE TRIGGER probe_naming_source BEFORE INSERT ON source_attachment
      WHEN NEW.filename = 'probe' AND EXISTS (SELECT 1 FROM source WHERE id = NEW.source_id)
      BEGIN SELECT RAISE(ABORT, 'probe-fired'); END;`);
    const before = ["probe_on_source", "probe_naming_source"].map((name) => storedTrigger(db, name));
    toLatest(db);
    expect(["probe_on_source", "probe_naming_source"].map((name) => storedTrigger(db, name))).toEqual(before);
    expect(db.prepare("SELECT count(*) AS n FROM probe_log").get()).toEqual({ n: 0 });
    insert(db, "source", jamieSource({ id: "jamie:new" }));
    expect(db.prepare("SELECT id FROM probe_log").all()).toEqual([{ id: "jamie:new" }]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'probe_index'").get()).toEqual({ name: "probe_index" });
    expect(() => insert(db, "source_attachment", { source_id: "jamie:m1", n: 1, filename: "probe", media_type: "a/b", size: null, external: null, text: null, text_origin: "none" })).toThrow("probe-fired");
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });

  it("an extra CHECK in the stored DDL survives", () => {
    const list = beforeFeeders.map((m) => (m.version === 1 ? { ...m, sql: m.sql.replace("feeder TEXT NOT NULL,", "feeder TEXT NOT NULL CHECK (feeder <> 'banned'),") } : m));
    const db = open(list);
    migrate(db, [...list, ...scopeMigrations.filter((m) => m.version > 5)], () => {
      throw new Error("meta exists");
    });
    expect(() => insert(db, "source", jamieSource({ feeder: "banned" }))).toThrow(/CHECK/);
    expect(insert(db, "source", jamieSource()).changes).toBe(1);
  });
});

describe("0008: a needle not exactly once aborts, the file stays unchanged", () => {
  function expectAbort(db: Db, message: RegExp): void {
    const dump = schemaDump(db);
    expect(() => {
      toLatest(db);
    }).toThrow(message);
    expect(schemaVersion(db)).toBe(7);
    expect(schemaDump(db)).toEqual(dump);
  }

  it.each([
    ["0 times", (sql: string) => sql.replace("kind IN ('jamie','mail','manual')", "kind IN ('manual','jamie','mail')"), /kind list of source: found 0 times/],
    ["2 times", (sql: string) => sql.replace("kind TEXT NOT NULL CHECK (kind IN ('jamie','mail','manual')),", "kind TEXT NOT NULL CHECK (kind IN ('jamie','mail','manual')) CHECK (kind IN ('jamie','mail','manual')),"), /kind list of source: found 2 times/],
  ])("kind list %s", (_name, change, message) => {
    const list = beforeFeeders.map((m) => (m.version === 1 ? { ...m, sql: change(m.sql) } : m));
    const db = open(list);
    const dump = schemaDump(db);
    expect(() => {
      migrate(db, [...list, ...scopeMigrations.filter((m) => m.version > 5)], () => {
        throw new Error("meta exists");
      });
    }).toThrow(message);
    expect(schemaVersion(db)).toBe(7);
    expect(schemaDump(db)).toEqual(dump);
  });

  it.each([
    ["terminal raise, 0", (s: string) => s.replace("RAISE(ABORT, 'terminal-state')", "RAISE(ABORT,'terminal-state')"), /terminal-state raise of rule_version_transition: found 0 times/],
    ["terminal raise, 2", (s: string) => s.replace("SELECT RAISE(ABORT, 'terminal-state')", "SELECT RAISE(ABORT, 'terminal-state') WHERE 0; SELECT RAISE(ABORT, 'terminal-state')"), /terminal-state raise of rule_version_transition: found 2 times/],
    ["superseded clause, 0", (s: string) => s.replace("(NEW.status = 'superseded' AND", "(NEW.status='superseded' AND"), /superseded clause of rule_version_transition: found 0 times/],
    ["superseded clause, 2", (s: string) => s.replace("OR (NEW.status = 'superseded' AND", "OR (NEW.status = 'superseded' AND 0) OR (NEW.status = 'superseded' AND"), /superseded clause of rule_version_transition: found 2 times/],
    ["proposed clause, 0", (s: string) => s.replace("(NEW.version > 1 AND NEW.status = 'proposed')", "(NEW.status = 'proposed' AND NEW.version > 1)"), /proposed clause of rule_version_transition: found 0 times/],
    ["proposed clause, 2", (s: string) => s.replace("OR (NEW.version > 1 AND NEW.status = 'proposed')", "OR (NEW.version > 1 AND NEW.status = 'proposed') OR (NEW.version > 1 AND NEW.status = 'proposed')"), /proposed clause of rule_version_transition: found 2 times/],
  ])("rule_version_transition: %s", (_name, change, message) => {
    const db = open();
    rewriteTrigger(db, "rule_version_transition", change);
    expectAbort(db, message);
  });

  it.each([
    ["0 times", (s: string) => s.replace("INSERT INTO redaction_seal (redaction_seq) VALUES (NEW.seq);", "INSERT INTO redaction_seal VALUES (NEW.seq);"), /seal of redaction_apply: found 0 times/],
    ["2 times", (s: string) => s.replace("INSERT INTO redaction_seal (redaction_seq) VALUES (NEW.seq);", "INSERT INTO redaction_seal (redaction_seq) VALUES (NEW.seq); INSERT INTO redaction_seal (redaction_seq) VALUES (NEW.seq);"), /seal of redaction_apply: found 2 times/],
  ])("seal of redaction_apply %s", (_name, change, message) => {
    const db = open();
    rewriteTrigger(db, "redaction_apply", change);
    expectAbort(db, message);
  });
});

function tombstone(db: Db, seq: number, target: string): void {
  insert(db, "redaction", { seq, id: `acme-t${String(seq).padStart(4, "0")}`, target, category: "other", decided_by: "person:1", decided_by_identity: "p@example.org", redacted_at: AT });
}

const NEW_SERVICE = { feeder: "service:1", now: new Date(AT) };
const JAMIE = "jamie:r1";

function jamieVersion(speaker: string, attachments: unknown[] = []): SourceRequest {
  return SourceRequest.parse({
    scope: "acme",
    source: { kind: "jamie", id: JAMIE, title: `Weekly ${speaker}`, occurred_at: AT, sender: "s@example.org", link: "https://jamie.example.org/r1" },
    segments: [{ start_s: 0, speaker, text: "Geheimer Inhalt der Besprechung" }],
    participants: [{ name: speaker, address: `${speaker.toLowerCase()}@example.org` }],
    attachments,
  });
}

/** Rows in all five content tables of one source. */
function fiveTables(db: Db): void {
  const attachment = { filename: "geheim.pdf", media_type: "application/pdf", size: 1, external: "graph:1", text: "Geheim", text_origin: "ocr" };
  expect(storeSource(db, jamieVersion("Anna"), NEW_SERVICE).ok).toBe(true);
  expect(storeSource(db, jamieVersion("Bert", [attachment]), NEW_SERVICE).ok).toBe(true);
  expect(storeSource(db, jamieVersion("Bert"), { feeder: "service:2", now: new Date(AT) }).ok).toBe(true);
  for (const table of CONTENT) expect((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n).toBeGreaterThan(0);
}

describe("0008: redaction reaches the versions and the lane (§5.6)", () => {
  it("with redaction in the file: injected once, guards instead of _no_update, foreign_key_check empty on filled rows", () => {
    const db = open();
    seed(db);
    tombstone(db, 1, `source/${MAIL}`);
    const before = snapshot(db);
    toLatest(db);
    expect(snapshot(db)).toEqual(before);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    const apply = storedTrigger(db, "redaction_apply");
    for (const table of CONTENT) {
      expect(apply.split(`UPDATE ${table} SET`).length).toBe(2);
      expect(apply.indexOf(`UPDATE ${table} SET`)).toBeLessThan(apply.indexOf("INSERT INTO redaction_seal"));
      const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?").all(table) as { name: string }[]).map((r) => r.name);
      expect(names).toEqual(expect.arrayContaining([`${table}_redaction_only`, `${table}_not_redacted`, `${table}_no_delete`]));
      expect(names).not.toContain(`${table}_no_update`);
    }
    // The guards of 0006 came back and hold on the rebuilt table.
    expect(() => insert(db, "source", jamieSource({ id: MAIL }))).toThrow(/redacted|UNIQUE/);
    expect(() => db.prepare("UPDATE source SET title = 'x' WHERE id = 'jamie:m1'").run()).toThrow("append-only");
  });

  it("registry: nullable exactly where a removed column may be NULL, so MARK and EMPTY keep it", () => {
    const db = open();
    toBeforeMailTitle(db);
    for (const entry of FEEDER_REDACTION_COLUMNS) {
      const info = db.prepare(`SELECT name, "notnull" AS required FROM pragma_table_info('${entry.table}')`).all() as { name: string; required: number }[];
      for (const column of entry.columns) {
        const rule = column.removedBy?.source;
        if (rule === undefined || rule === "NULLIFY") continue;
        expect(`${entry.table}.${column.name} ${String(column.nullable === true)}`).toBe(`${entry.table}.${column.name} ${String(info.find((c) => c.name === column.name)?.required === 0)}`);
      }
    }
  });

  it("the printed literals of redactionSql: CASE only on a nullable column", () => {
    const db = open();
    seed(db);
    toBeforeMailTitle(db);
    const apply = storedTrigger(db, "redaction_apply");
    expect(apply).toContain(`UPDATE source_version_attachment SET filename = '${M}', external = NULL, text = CASE WHEN text IS NULL THEN NULL ELSE '${M}' END WHERE NEW.target = 'source/' || source_id;`);
    expect(apply).toContain(`UPDATE source_version SET title = '${M}', sender = NULL, link = NULL, excerpt = CASE WHEN excerpt IS NULL THEN NULL ELSE '${M}' END, fulltext_sha256 = '' WHERE NEW.target = 'source/' || source_id;`);
    const guard = storedTrigger(db, "source_version_attachment_redaction_only");
    expect(guard).toContain(`NEW.filename IS '${M}'`);
    expect(guard).toContain("NEW.external IS NULL");
    expect(guard).toContain(`NEW.text IS (CASE WHEN OLD.text IS NULL THEN NULL ELSE '${M}' END)`);
    expect(guard).toContain("NEW.text_origin IS OLD.text_origin");
  });

  it("an attachment without text stays without text, so CHECK ((text_origin = 'none') = (text IS NULL)) holds, and a meeting's excerpt stays NULL", () => {
    const db = open();
    toLatest(db);
    insert(db, "source", jamieSource());
    const none = { filename: "ohne.pdf", media_type: "application/pdf", size: 1, external: null, text: null, text_origin: null };
    expect(storeSource(db, jamieVersion("Anna"), NEW_SERVICE).ok).toBe(true);
    expect(storeSource(db, jamieVersion("Bert", [none]), NEW_SERVICE).ok).toBe(true);
    tombstone(db, 1, `source/${JAMIE}`);
    expect(db.prepare("SELECT filename, text, text_origin FROM source_version_attachment").all()).toEqual([{ filename: M, text: null, text_origin: "none" }]);
    expect(db.prepare("SELECT excerpt FROM source_version").all()).toEqual([{ excerpt: null }]);
  });

  it("a tombstone clears all five tables; every other row stays", () => {
    const db = open();
    toLatest(db);
    insert(db, "source", jamieSource());
    fiveTables(db);
    tombstone(db, 1, `source/${JAMIE}`);
    expect(db.prepare("SELECT target FROM redaction_open").all()).toEqual([]);
    expect(db.prepare("SELECT version, title, sender, link, excerpt, fulltext_sha256 FROM source_version WHERE source_id = ?").all(JAMIE)).toEqual([
      { version: 2, title: M, sender: null, link: null, excerpt: null, fulltext_sha256: "" },
    ]);
    expect(db.prepare("SELECT speaker, text FROM source_version_segment").all()).toEqual([{ speaker: null, text: M }]);
    expect(db.prepare("SELECT filename, external, text FROM source_version_attachment").all()).toEqual([{ filename: M, external: null, text: M }]);
    expect(db.prepare("SELECT DISTINCT name, address FROM source_participant").all()).toEqual([{ name: M, address: null }]);
    expect(db.prepare("SELECT request_json, fulltext_sha256 FROM source_lane").all()).toEqual([{ request_json: M, fulltext_sha256: "" }]);
    expect(db.prepare("SELECT title FROM source WHERE id = 'jamie:m1'").get()).toEqual({ title: "Weekly" });
    const dump = JSON.stringify(CONTENT.map((table) => db.prepare(`SELECT * FROM ${table}`).all()));
    expect(dump).not.toContain("Geheim");
    expect(dump).not.toContain("example.org");
  });

  it("after the seal a direct update aborts, and a new row of a redacted source aborts with redacted", () => {
    const db = open();
    toLatest(db);
    fiveTables(db);
    for (const table of CONTENT) {
      expect(() => db.prepare(`UPDATE ${table} SET ${table === "source_lane" ? "request_json" : table === "source_version" ? "title" : table === "source_version_segment" ? "text" : table === "source_version_attachment" ? "filename" : "name"} = 'x'`).run()).toThrow("append-only");
    }
    tombstone(db, 1, `source/${JAMIE}`);
    expect(() => db.prepare("UPDATE source_version SET title = 'x'").run()).toThrow("append-only");
    expect(() => insert(db, "source_participant", { source_id: JAMIE, version: 1, n: 9, name: "x", address: null })).toThrow("redacted");
    expect(() => insert(db, "source_lane", { feeder: "service:3", source_id: JAMIE, version: 1, request_json: "{}", fulltext_sha256: "a", stored_at: AT })).toThrow("redacted");
    expect(() => insert(db, "source_version", { source_id: JAMIE, version: 3, title: "x", occurred_at: AT, sender: null, link: null, excerpt: null, fulltext_sha256: "a", changes: '["text"]', fetched_at: AT, feeder: "service:1" })).toThrow("redacted");
    expect(() => insert(db, "source_version_segment", { source_id: JAMIE, version: 2, n: 9, start_s: 0, speaker: null, text: "x" })).toThrow("redacted");
    expect(() => insert(db, "source_version_attachment", { source_id: JAMIE, version: 2, n: 2, filename: "x", media_type: "a/b", size: null, external: null, text: null, text_origin: "none" })).toThrow("redacted");
  });

  it("registry: the columns of each content table, in table_xinfo order, in the form of redaction.md §3.2", () => {
    const db = open();
    toLatest(db);
    for (const entry of FEEDER_REDACTION_COLUMNS) {
      const names = (db.prepare(`SELECT name FROM pragma_table_xinfo('${entry.table}')`).all() as { name: string }[]).map((r) => r.name).filter((name) => !LATER_COLUMNS.has(name));
      expect(entry.columns.map((c) => c.name)).toEqual(names);
      expect(entry.covers.source("t", "OLD.")).toBe("t = 'source/' || OLD.source_id");
    }
  });
});

describe("0008: the new tables", () => {
  function filled(): Db {
    const db = open();
    seed(db);
    toLatest(db);
    insert(db, "source_version", { source_id: "jamie:m1", version: 2, title: "T", occurred_at: AT, sender: null, link: null, excerpt: null, fulltext_sha256: "c", changes: '["text"]', fetched_at: AT, feeder: "service:1" });
    insert(db, "source_version_segment", { source_id: "jamie:m1", version: 2, n: 1, start_s: 0, speaker: null, text: "x" });
    insert(db, "source_version_attachment", { source_id: "jamie:m1", version: 2, n: 1, filename: "f", media_type: "a/b", size: null, external: null, text: null, text_origin: "none" });
    insert(db, "source_participant", { source_id: "jamie:m1", version: 2, n: 1, name: "A", address: null });
    insert(db, "source_event", { source_id: "jamie:m1", kind: "foreign-copy", actor: "service:2", ref: null, at: AT });
    insert(db, "rule_source_check", { rule_id: "acme-0001", rule_version: 1, source_id: "jamie:m1", source_version: 1, outcome: "proposed", at: AT });
    insert(db, "source_lane", { feeder: "service:2", source_id: "jamie:m1", version: 1, request_json: "{}", fulltext_sha256: "c", stored_at: AT });
    return db;
  }

  it.each(SEVEN)("UPDATE and DELETE abort on %s", (table) => {
    const db = filled();
    expect(() => db.prepare(`UPDATE ${table} SET source_id = source_id`).run()).toThrow("append-only");
    expect(() => db.prepare(`DELETE FROM ${table}`).run()).toThrow("append-only");
    expect((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n).toBe(1);
  });

  it("the guards refuse a foreign feeder, a gap, a manual source and the wrong shape", () => {
    const db = open();
    seed(db);
    toLatest(db);
    const row = (o: Row): Row => ({ source_id: "jamie:m1", version: 2, title: "T", occurred_at: AT, sender: null, link: null, excerpt: null, fulltext_sha256: "c", changes: '["text"]', fetched_at: AT, feeder: "service:1", ...o });
    expect(() => insert(db, "source_version", row({ feeder: "service:2" }))).toThrow("source-not-own");
    expect(() => insert(db, "source_version", row({ version: 3 }))).toThrow("version-gap");
    expect(() => insert(db, "source_version", row({ source_id: "manual:person:1", feeder: "person:1" }))).toThrow("source-manual");
    expect(() => insert(db, "source_version", row({ excerpt: "text on a meeting" }))).toThrow("source-shape");
    expect(() => insert(db, "source_version", row({ source_id: MAIL }))).toThrow("source-shape");
    expect(() => insert(db, "source_version", row({ changes: "[]" }))).toThrow(/CHECK/);
    expect(insert(db, "source_version", row({})).changes).toBe(1);
    expect(() => insert(db, "source_version_attachment", { source_id: "jamie:m1", version: 2, n: 2, filename: "f", media_type: "a/b", size: null, external: null, text: null, text_origin: "none" })).toThrow("attachment-gap");
    expect(() => insert(db, "source_participant", { source_id: "jamie:m1", version: 3, n: 1, name: "A", address: null })).toThrow("version-gap");
    expect(() => insert(db, "source_participant", { source_id: "jamie:m1", version: 1, n: 1, name: "A", address: "UPPER@example.org" })).toThrow(/CHECK/);
    expect(() => insert(db, "source_lane", { feeder: "service:1", source_id: "jamie:m1", version: 1, request_json: "{}", fulltext_sha256: "c", stored_at: AT })).toThrow("source-own-lane");
    expect(() => insert(db, "source_lane", { feeder: "service:2", source_id: "jamie:m1", version: 2, request_json: "{}", fulltext_sha256: "c", stored_at: AT })).toThrow("version-gap");
    expect(() => insert(db, "rule_source_check", { rule_id: "acme-0001", rule_version: 1, source_id: MAIL, source_version: 1, outcome: "proposed", at: AT })).toThrow("source-immutable");
    expect(() => insert(db, "source_event", { source_id: "jamie:m1", kind: "link-unresolved", actor: "x", ref: null, at: AT })).toThrow(/CHECK/);
  });

  it("the export list and the append-only inventory know all seven", () => {
    const db = open();
    toLatest(db);
    for (const table of SEVEN) expect(EXPORTED_TABLES).toContain(table);
    expect(exportedTables(db)).toEqual(expect.arrayContaining(SEVEN));
    expect(appendOnlyTables(db)).toEqual(expect.arrayContaining(SEVEN));
  });
});

describe("0008: rule_version guards, each pair the same INSERT (§5.5)", () => {
  const PERSON = "person:1";
  const REFRESH = "feeder-refresh@service:1";

  /** Rule 1 at `status` as its newest version; rule 2 exists to be named by `supersedes`. */
  function ruleAt(status: "proposed" | "confirmed"): Db {
    const db = open();
    seed(db);
    toLatest(db);
    if (status === "confirmed") insert(db, "rule_version", version({ version: 2, status: "confirmed", reason: "ok", changed_by: PERSON, changed_at: AT }));
    return db;
  }

  function next(db: Db, change: Row): Row {
    const newest = db.prepare("SELECT * FROM rule_version WHERE rule_id = 'acme-0001' ORDER BY version DESC LIMIT 1").get() as Row;
    return { ...newest, version: Number(newest.version) + 1, changed_at: AT, ...change };
  }

  /** Runs the insert and rolls it back, so one fixture serves a whole pair. */
  function attempt(db: Db, row: Row): string {
    db.exec("SAVEPOINT try_insert");
    try {
      insert(db, "rule_version", row);
      return "passed";
    } catch (error) {
      return (error as Error).message;
    } finally {
      db.exec("ROLLBACK TO try_insert; RELEASE try_insert");
    }
  }

  const TRANSITIONS: [string, "proposed" | "confirmed", Row][] = [
    ["confirmed → proposed, quote-lost", "confirmed", { status: "proposed", reason: "source-refresh:quote-lost" }],
    ["confirmed → proposed, review", "confirmed", { status: "proposed", reason: "source-refresh:review" }],
    ["confirmed → proposed, speaker-suspect", "confirmed", { status: "proposed", reason: "source-refresh:speaker-suspect" }],
    ["confirmed → confirmed, speaker", "confirmed", { status: "confirmed", reason: "source-refresh:speaker", speaker: "Bert" }],
    ["proposed → proposed, speaker", "proposed", { status: "proposed", reason: "source-refresh:speaker", speaker: "Bert" }],
    ["proposed → proposed, reclassify", "proposed", { status: "proposed", reason: "source-refresh:reclassify" }],
  ];

  describe.each(TRANSITIONS)("%s", (_name, from, change) => {
    it("passes with both marks, fails with a changed column", () => {
      const db = ruleAt(from);
      const marked = next(db, { ...change, changed_by: REFRESH });
      expect(attempt(db, marked)).toBe("passed");
      for (const [column, value] of [
        ["statement", "A statement somebody else wrote."],
        ["keywords", '["anders"]'],
        ["kind", "note"],
        ["said_at", "2026-01-01T00:00:00Z"],
        ["valid_from", "2020-01-01"],
        ["relations", "[]"],
        ["supersedes", "acme-0002"],
      ] as const) {
        expect(attempt(db, { ...marked, [column]: value }), column).toBe("refresh-changed-content");
      }
      expect(attempt(db, { ...marked, quote: "ein anderes wörtliches Zitat aus der Quelle" })).toMatch(/refresh-changed-content|source-immutable/);
    });

    it("fails with one mark only", () => {
      const db = ruleAt(from);
      const marked = next(db, { ...change, changed_by: REFRESH });
      expect(attempt(db, marked)).toBe("passed");
      expect(attempt(db, { ...marked, reason: "something a person wrote" })).toBe("invalid-transition");
      if (marked.status === "proposed") {
        expect(attempt(db, { ...marked, changed_by: PERSON })).toBe("invalid-transition");
        expect(attempt(db, { ...marked, changed_by: PERSON, reason: "no mark at all" })).toBe("invalid-transition");
      }
    });
  });

  it("the refused combinations of reason and transition, each next to the one that passes", () => {
    const confirmed = ruleAt("confirmed");
    const speaker = next(confirmed, { status: "confirmed", reason: "source-refresh:speaker", changed_by: REFRESH, speaker: "Bert" });
    expect(attempt(confirmed, speaker)).toBe("passed");
    expect(attempt(confirmed, { ...speaker, speaker: null }), "unchanged speaker").toBe("refresh-changed-content");
    expect(attempt(confirmed, { ...speaker, status: "proposed", reason: "source-refresh:quote-lost" }), "speaker changed on a demotion").toBe("refresh-changed-content");
    expect(attempt(confirmed, next(confirmed, { status: "proposed", reason: "source-refresh:reclassify", changed_by: REFRESH }))).toBe("refresh-changed-content");
    const proposed = ruleAt("proposed");
    expect(attempt(proposed, next(proposed, { status: "proposed", reason: "source-refresh:reclassify", changed_by: REFRESH }))).toBe("passed");
    expect(attempt(proposed, next(proposed, { status: "proposed", reason: "source-refresh:quote-lost", changed_by: REFRESH }))).toBe("refresh-changed-content");
  });

  it("proposed → confirmed, superseded and rejected do not go by this path", () => {
    const proposed = ruleAt("proposed");
    const person = next(proposed, { status: "confirmed", reason: "looks right", changed_by: PERSON });
    expect(attempt(proposed, person)).toBe("passed");
    expect(attempt(proposed, { ...person, changed_by: REFRESH, reason: "source-refresh:review" })).toBe("refresh-changed-content");
    const rejected = next(proposed, { status: "rejected", reason: "wrong", changed_by: PERSON });
    expect(attempt(proposed, rejected)).toBe("passed");
    expect(attempt(proposed, { ...rejected, changed_by: REFRESH, reason: "source-refresh:review" })).toBe("invalid-transition");
    const confirmed = ruleAt("confirmed");
    const superseded = next(confirmed, { status: "superseded", valid_until: "2026-11-06", reason: "replaced", changed_by: PERSON });
    expect(attempt(confirmed, superseded)).toBe("passed");
    expect(attempt(confirmed, { ...superseded, changed_by: REFRESH, reason: "source-refresh:review" })).toBe("invalid-transition");
  });

  it("a refresh cannot touch a superseded or rejected rule", () => {
    const db = ruleAt("confirmed");
    insert(db, "rule_version", next(db, { status: "superseded", valid_until: "2026-11-06", reason: "replaced", changed_by: PERSON }));
    expect(attempt(db, next(db, { status: "proposed", valid_until: null, reason: "source-refresh:review", changed_by: REFRESH }))).toMatch(/terminal-state|refresh-changed-content/);
    const other = ruleAt("proposed");
    insert(other, "rule_version", next(other, { status: "rejected", reason: "wrong", changed_by: PERSON }));
    expect(attempt(other, next(other, { status: "proposed", reason: "source-refresh:reclassify", changed_by: REFRESH }))).toMatch(/terminal-state|refresh-changed-content/);
  });

  it("a person's confirm with a reason starting source-refresh: passes and widens nothing", () => {
    const db = ruleAt("proposed");
    const confirm = next(db, { status: "confirmed", reason: "source-refresh: checked it", changed_by: PERSON });
    expect(attempt(db, confirm)).toBe("passed");
    expect(attempt(db, { ...confirm, status: "proposed" })).toBe("invalid-transition");
    expect(attempt(db, { ...confirm, status: "proposed", reason: "source-refresh:review" })).toBe("invalid-transition");
  });

  it("without any of this the old rule holds: a later proposed version is refused", () => {
    const db = ruleAt("confirmed");
    expect(attempt(db, next(db, { status: "proposed", reason: "again", changed_by: PERSON }))).toBe("invalid-transition");
  });
});

