import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { copySchemaProblemOf } from "../../src/db/copy-schema.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { storeAndRefresh } from "../../src/decision/policy/source-refresh.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { searchSettings } from "../../src/domain/rules.js";
import { parseConfig } from "../../src/config/file.js";
import { missingPassageVectors, writePassageVectors } from "../../src/search/semantic/passage-store.js";
import { MODELS } from "../../src/search/semantic/models.js";
import { validConfig } from "../support/config.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";

const PAGE = "notion:9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b";
const SEARCH = searchSettings(parseConfig(validConfig()));
const SPEC = { ...MODELS["granite-embedding-311m-multilingual-r2"], dims: 4 };
const log = { info: () => undefined, warn: () => undefined, error: () => undefined } as never;
const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

/** What fresh migrations up to `version` write, with `meta` at that version. */
function copyAtVersion(version: number, name: string): string {
  const path = join(tempDir(), name);
  const db = new Database(path);
  for (const migration of scopeMigrations) {
    if (migration.version > version) continue;
    if (migration.build !== undefined) db.exec(migration.build(db));
    db.exec(migration.sql);
  }
  db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(version, NOW.toISOString());
  db.close();
  return path;
}

describe("copies and the passage tables (D403, docs/redaction.md §7)", () => {
  it("a copy of a scope with passages, lexical rows and vectors passes the schema check and keeps them", () => {
    const stores = openStores(tempDir());
    opened.push(stores);
    stores.scopes.create("acme");
    const db = stores.scopes.open("acme");
    const request = SourceRequest.parse({
      scope: "acme",
      source: { kind: "notion", id: PAGE, title: "Werkstatt", occurred_at: "2026-11-02T08:00:00.000Z", sender: null, link: "https://www.notion.so/y" },
      segments: [{ start_s: 0, speaker: null, text: "Bohrer nach Gebrauch zurücklegen.", heading_path: ["Werkzeug"] }],
      attachments: [],
    });
    const stored = storeAndRefresh(db, request, { feeder: "connector:acme-notion", now: NOW, search: SEARCH, approval: undefined, release: undefined, agentEmails: new Set<string>(), log });
    expect(stored.ok && stored.passages).toBe(true);
    const rows = missingPassageVectors(db, SPEC);
    writePassageVectors(db, rows.map((r) => ({ seq: r.seq, model: SPEC.id, dims: 4, textSha256: r.textSha256, vector: new Float32Array([0, 1, 0, 0]) })), NOW);
    const path = join(tempDir(), "copy.sqlite");
    db.prepare("VACUUM INTO ?").run(path);
    expect(copySchemaProblemOf(path)).toBeNull();
    const copy = new Database(path, { readonly: true });
    expect(["passage", "vec_passage", "lex_passage_doc"].map((t) => copy.prepare(`SELECT count(*) FROM ${t}`).pluck().get())).toEqual([1, 1, 1]);
    copy.close();
  });

  it("a version-31 file holding the passage tables is refused: no release wrote one", () => {
    const path = copyAtVersion(31, "v31-with-passages.sqlite");
    const migration = scopeMigrations.find((m) => m.version === 32);
    if (migration === undefined) throw new Error("migration 32 missing");
    const db = new Database(path);
    db.exec(migration.sql);
    db.close();
    expect(copySchemaProblemOf(path)).toContain("schema-unexpected");
  });

  it("a table under a passage lexical name at version 32 is refused", () => {
    const path = copyAtVersion(32, "v32-forged.sqlite");
    expect(copySchemaProblemOf(path)).toBeNull();
    const db = new Database(path);
    db.exec("CREATE TABLE lex_passage_meta_9 (x); INSERT INTO lex_passage_meta_9 VALUES ('kept')");
    db.close();
    const problem = copySchemaProblemOf(path) ?? "";
    expect(problem).toContain("schema-unexpected");
    expect(problem).toContain("1 table");
  });
});
