import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../../../src/db/connection.js";
import { storeAndRefresh } from "../../../src/decision/policy/source-refresh.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { searchSettings } from "../../../src/domain/rules.js";
import { parseConfig } from "../../../src/config/file.js";
import { buildExport, exportedTables } from "../../../src/export/export.js";
import { jsonLogger } from "../../../src/log.js";
import { dropPassageIndex, PASSAGE_INDEX_TABLES, passageIndex, reindexPassages } from "../../../src/db/passages.js";
import type { EmbedKind } from "../../../src/search/semantic/embedder.js";
import { startVectorIndexer } from "../../../src/search/semantic/indexer.js";
import { validConfig } from "../../support/config.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../../support/db.js";
import { tombstone } from "../../support/redaction.js";
import { FakeEmbedder, fakeHandle } from "../semantic/fake-embedder.js";

/** Invented data: a Notion page "Lieferanten" of the scope acme. */
const PAGE = "notion:7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d";
const SEARCH = searchSettings(parseConfig(validConfig()));
const log = { info: () => undefined, warn: () => undefined, error: () => undefined } as never;

let stores: Stores;
let db: Db;
beforeEach(() => {
  stores = openStores(tempDir());
  stores.scopes.create("acme");
  db = stores.scopes.open("acme");
});
afterEach(() => {
  closeStores(stores);
});

function page(texts: { text: string; path?: string[] }[], edited = "2026-11-02T08:00:00.000Z"): SourceRequest {
  return SourceRequest.parse({
    scope: "acme",
    source: { kind: "notion", id: PAGE, title: "Lieferanten", occurred_at: edited, sender: null, link: "https://www.notion.so/x" },
    segments: texts.map(({ text, path }) => ({ start_s: 0, speaker: null, text, ...(path === undefined ? {} : { heading_path: path }) })),
    attachments: [],
  });
}

function store(request: SourceRequest) {
  const result = storeAndRefresh(db, request, { feeder: "connector:acme-notion", now: NOW, search: SEARCH, approval: undefined, release: undefined, agentEmails: new Set<string>(), log });
  if (!result.ok) throw new Error(result.conflict);
  return result;
}

const passages = () => db.prepare("SELECT version, passage_no, heading_path, text FROM passage ORDER BY seq").all();
const count = (table: string) => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;

describe("passages on paths the store tests do not walk (D403)", () => {
  it("a new version that only moved headings renews the passages with the new heading path", () => {
    store(page([{ text: "Haken nur über den Einkauf bestellen.", path: ["Einkauf"] }]));
    const result = store(page([{ text: "Haken nur über den Einkauf bestellen.", path: ["Beschaffung"] }]));
    expect(result.refresh).toMatchObject({ changes: ["headings"], rules: [], wroteVersions: false });
    expect(result.passages).toBe(true);
    expect(passages()).toEqual([{ version: 2, passage_no: 1, heading_path: '["Beschaffung"]', text: "Haken nur über den Einkauf bestellen." }]);
  });

  it("a redacted source gets no passages, neither on a rebuild of the index nor on a re-index", () => {
    store(page([{ text: "Ösen kommen vom Großhandel.", path: ["Material"] }]));
    expect(count("passage")).toBe(1);
    tombstone(db, `source/${PAGE}`);
    db.exec("DELETE FROM lex_passage_meta");
    dropPassageIndex(db);
    passageIndex(db, SEARCH.lexical);
    expect(count("passage")).toBe(0);
    expect(count("lex_passage_doc")).toBe(0);
    expect(reindexPassages(db, PAGE, SEARCH.lexical)).toBe(false);
    expect(count("passage")).toBe(0);
  });

  it("an export holds no passage table and no row of one", () => {
    store(page([{ text: "Ösen kommen vom Großhandel.", path: ["Material"] }]));
    expect(count("passage")).toBe(1);
    const tables = exportedTables(db);
    for (const table of PASSAGE_INDEX_TABLES) expect(tables, table).not.toContain(table);
    expect(tables.filter((t) => t.includes("passage"))).toEqual([]);
    const result = buildExport(db, { zone: "Europe/Berlin", now: NOW });
    const content = result.files.find((f) => f.name === "history.jsonl")?.content ?? "";
    const lines = Buffer.from(content).toString("utf8").trim().split("\n").map((l) => JSON.parse(l) as { table: string });
    expect(lines.filter((l) => l.table.includes("passage"))).toEqual([]);
    expect(Object.keys(result.manifest.counts).filter((t) => t.includes("passage"))).toEqual([]);
  });
});

/** Holds the first document batch until released, so a re-index can land while it is in flight. */
class GatedEmbedder extends FakeEmbedder {
  readonly seen: string[][] = [];
  private held = true;
  private release: () => void = () => undefined;
  private readonly gate = new Promise<void>((resolve) => {
    this.release = resolve;
  });
  entered: Promise<void>;
  private enter: () => void = () => undefined;

  constructor() {
    super();
    this.entered = new Promise<void>((resolve) => {
      this.enter = resolve;
    });
  }

  open(): void {
    this.release();
  }

  override async embed(texts: readonly string[], kind: EmbedKind, signal?: AbortSignal): Promise<Float32Array[]> {
    if (kind === "document") this.seen.push([...texts]);
    if (kind === "document" && this.held) {
      this.held = false;
      this.enter();
      await this.gate;
    }
    return super.embed(texts, kind, signal);
  }
}

describe("the vector indexer and passages (D403)", () => {
  it("embeds passages after the rules and drops a vector whose passage was replaced in flight", async () => {
    store(page([{ text: "Alter Absatz über Haken.", path: ["A"] }]));
    const oldSha = db.prepare("SELECT text_sha256 FROM passage").pluck().get() as string;
    const embedder = new GatedEmbedder();
    const ix = startVectorIndexer({
      handle: fakeHandle(embedder),
      scopes: ["acme"],
      exists: (s) => stores.scopes.exists(s),
      open: (s) => stores.scopes.open(s),
      now: () => NOW,
      log: jsonLogger(() => undefined),
      debounceMs: 20,
    });
    await embedder.entered;
    expect(embedder.seen).toEqual([["Lieferanten › A\nAlter Absatz über Haken."]]);
    expect(store(page([{ text: "Neuer Absatz über Ösen.", path: ["A"] }], "2026-11-03T08:00:00.000Z")).passages).toBe(true);
    embedder.open();
    await vi.waitFor(() => {
      expect(ix.status("acme").running).toBe(false);
    });
    expect(db.prepare("SELECT count(*) FROM vec_passage WHERE text_sha256 = ?").pluck().get(oldSha)).toBe(0);
    ix.notify("acme");
    await vi.waitFor(() => {
      expect(ix.status("acme").passages).toEqual({ total: 1, embedded: 1 });
    });
    const current = db.prepare("SELECT p.text_sha256 AS passage, v.text_sha256 AS vector FROM passage p JOIN vec_passage v ON v.seq = p.seq").all();
    expect(current).toEqual([{ passage: expect.not.stringMatching(oldSha) as unknown, vector: expect.any(String) as unknown }]);
    const [row] = current as { passage: string; vector: string }[];
    expect(row?.vector).toBe(row?.passage);
    expect(embedder.seen.at(-1)).toEqual(["Lieferanten › A\nNeuer Absatz über Ösen."]);
    await ix.stop();
  });
});
