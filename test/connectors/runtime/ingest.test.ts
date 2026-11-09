import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig, type Config } from "../../../src/config/file.js";
import type { IngestConnectorConfig } from "../../../src/config/memory/connectors.js";
import { DOCUMENT_FORMAT, ingestRuntime, documentRequest } from "../../../src/connectors/runtime/ingest.js";
import { addPending, cursorOf, dropCursor, setCursorOf } from "../../../src/connectors/runtime/state.js";
import type { ForeignDocument, GoneDocument, IngestConnector } from "../../../src/contracts/connector.js";
import { FakeIngestConnector, FakeSourceVersionListener } from "../../../src/contracts/fakes/index.js";
import type { Db } from "../../../src/db/connection.js";
import { checkQuote } from "../../../src/domain/quote-check.js";
import { opsDbWith } from "../../helpers/migrate-with.js";
import { validConfig } from "../../support/config.js";
import { closeStores, openStores, tempDir, type Stores } from "../../support/db.js";

const PAGE = "0f1e2d3c-4b5a-4968-8776-655443322110";
const OTHER = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const SOURCE = `notion:${PAGE}`;
const silentLog = { info: () => undefined, warn: () => undefined, error: () => undefined } as never;

const connectorConfig: IngestConnectorConfig = {
  id: "acme-notion",
  kind: "ingest",
  system: "notion",
  scope: "acme",
  roots: ["workspace"],
  extract: "all",
  poll_minutes: 60,
  token_env: "GROUNDNOTE_CONNECTOR_NOTION_ACME",
  mcp: null,
};

/** The fake of package 0, with page ids Notion's form and a clock the test moves. */
function page(text: readonly string[], edited = "2026-11-02T08:00:00.000Z", ref = PAGE): { ref: string; title: string; edited_at: string; text: readonly string[] } {
  return { ref, title: "Lieferanten", edited_at: edited, text };
}

let stores: Stores;
let scope: Db;
let ops: Db;
let config: Config;
let now: Date;
let listener: FakeSourceVersionListener;

beforeEach(() => {
  stores = openStores(tempDir());
  stores.scopes.create("acme");
  scope = stores.scopes.open("acme");
  ops = opsDbWith([]);
  config = parseConfig(validConfig());
  now = new Date("2026-11-03T10:00:00.000Z");
  listener = new FakeSourceVersionListener();
});
afterEach(() => {
  ops.close();
  closeStores(stores);
});

function runtime(connector: IngestConnector, over: Partial<IngestConnectorConfig> = {}) {
  return ingestRuntime({ ...connectorConfig, ...over }, connector, { ops, scopes: stores.scopes, config, fetch: () => Promise.reject(new Error("no network")), now: () => now, release: undefined, log: silentLog, listener });
}

const sourceCount = (): number => (scope.prepare("SELECT count(*) AS n FROM source").get() as { n: number }).n;
const latest = (): number => (scope.prepare("SELECT version FROM current_source WHERE id = ?").get(SOURCE) as { version: number }).version;

describe("the ingest runtime", () => {
  it("stores every page of the first reconciliation as a notion source with one job each", async () => {
    const fake = new FakeIngestConnector("notion");
    fake.put(page(["Bei schwarzen Haken immer erst die Lieferzeit abfragen."]));
    fake.put(page(["Rahmenvertrag läuft bis Ende 2027."], "2026-11-02T09:00:00.000Z", OTHER));
    await runtime(fake).tick();
    expect(sourceCount()).toBe(2);
    expect(scope.prepare("SELECT kind, feeder FROM source WHERE id = ?").get(SOURCE)).toEqual({ kind: "notion", feeder: "connector:acme-notion" });
    expect(checkQuote(scope, { kind: "notion", id: SOURCE, quote: "Bei schwarzen Haken immer erst die Lieferzeit abfragen" })).toBe("found");
    expect(listener.jobs.map((j) => [j.source_id, j.version, j.extract])).toEqual([[SOURCE, 1, true], [`notion:${OTHER}`, 1, true]]);
  });

  it("a changed page gives exactly one new version, an unchanged one none", async () => {
    const fake = new FakeIngestConnector("notion");
    fake.put(page(["Lieferzeit vorher abfragen."]));
    const run = runtime(fake);
    await run.tick();
    fake.put(page(["Lieferzeit vorher abfragen."], "2026-11-03T08:00:00.000Z"));
    now = new Date(now.getTime() + 61 * 60_000);
    await run.tick();
    expect(latest()).toBe(1);
    fake.put(page(["Lieferzeit vorher beim Lager abfragen."], "2026-11-03T09:00:00.000Z"));
    now = new Date(now.getTime() + 61 * 60_000);
    await run.tick();
    expect(latest()).toBe(2);
    expect(listener.jobs.filter((j) => j.source_id === SOURCE).map((j) => j.version)).toEqual([1, 2]);
  });

  it("catches up on a page whose webhook was lost, at the next reconciliation", async () => {
    const fake = new FakeIngestConnector("notion");
    const run = runtime(fake);
    await run.tick();
    fake.put(page(["Neue Seite ohne Ereignis."]));
    await run.tick();
    expect(sourceCount()).toBe(0);
    now = new Date(now.getTime() + 61 * 60_000);
    await run.tick();
    expect(sourceCount()).toBe(1);
  });

  it("reads a ref a webhook queued at once, before the reconciliation is due", async () => {
    const fake = new FakeIngestConnector("notion");
    const run = runtime(fake);
    await run.tick();
    fake.put(page(["Sofort lesen."]));
    addPending(ops, "connector:acme-notion", [PAGE], now);
    await run.tick();
    expect(sourceCount()).toBe(1);
    expect(run.status().pending).toBe(0);
  });

  it.each(["data_source", "database"])("an event of a whole %s makes the reconciliation due at once", async (kind) => {
    const fake = new FakeIngestConnector("notion");
    const run = runtime(fake);
    await run.tick();
    fake.put(page(["Neue Zeile der Datenbank."]));
    addPending(ops, "connector:acme-notion", [`${kind}:${OTHER}`], now);
    await run.tick();
    expect(sourceCount()).toBe(1);
    expect(run.status().pending).toBe(0);
  });

  it("notes a deleted page on its source and removes nothing; a restored one gets a second note", async () => {
    const fake = new FakeIngestConnector("notion");
    fake.put(page(["Wird gelöscht."]));
    const run = runtime(fake);
    await run.tick();
    fake.remove(PAGE, "2026-11-03T08:00:00.000Z");
    now = new Date(now.getTime() + 61 * 60_000);
    await run.tick();
    fake.put(page(["Wird gelöscht."], "2026-11-03T09:00:00.000Z"));
    now = new Date(now.getTime() + 61 * 60_000);
    await run.tick();
    expect(sourceCount()).toBe(1);
    expect((scope.prepare("SELECT kind FROM source_event WHERE source_id = ? ORDER BY id").all(SOURCE) as { kind: string }[]).map((r) => r.kind)).toEqual(["deleted-upstream", "restored-upstream"]);
    expect(run.status().items).toEqual({ present: 1, gone: 0 });
  });

  it("passes extract: \"off\" of the connector to the job, so the result is skipped, not missing", async () => {
    const fake = new FakeIngestConnector("notion");
    fake.put(page(["Ohne Auswertung."]));
    await runtime(fake, { extract: "off" }).tick();
    expect(listener.jobs).toEqual([{ scope: "acme", source_id: SOURCE, version: 1, extract: false }]);
  });

  it("keeps its cursor when a read fails, reports a code, never the error text, and tries again at the next poll", async () => {
    const fake = new FakeIngestConnector("notion");
    fake.put(page(["Erste Seite."]));
    let failure: Error | null = Object.assign(new Error("Bearer secret-token rejected"), { code: "unreachable" });
    const switching: IngestConnector = {
      kind: "ingest",
      changes: (cursor) => fake.changes(cursor),
      fetch: (ref): Promise<ForeignDocument | GoneDocument> => (failure === null ? fake.fetch(ref) : Promise.reject(failure)),
    };
    const run = runtime(switching);
    await run.tick();
    expect(run.status().failing).toBe("unreachable");
    failure = new Error("Bearer secret-token rejected");
    now = new Date(now.getTime() + 60 * 60_000);
    await run.tick();
    expect(run.status().failing).toBe("connector-failed");
    expect(JSON.stringify(run.status())).not.toContain("secret-token");
    failure = null;
    await run.tick();
    expect(sourceCount()).toBe(0);
    now = new Date(now.getTime() + 60 * 60_000);
    await run.tick();
    expect(sourceCount()).toBe(1);
    expect(run.status().failing).toBeNull();
  });

  it("passes over a change that fails three polls in a row, so one page cannot hold the cursor", async () => {
    const fake = new FakeIngestConnector("notion");
    fake.put(page(["Kaputte Seite."]));
    fake.put(page(["Gute Seite."], "2026-11-02T09:00:00.000Z", OTHER));
    const run = runtime({ kind: "ingest", changes: (cursor) => fake.changes(cursor), fetch: (ref) => (ref === PAGE ? Promise.reject(Object.assign(new Error("x"), { code: "http-400" })) : fake.fetch(ref)) });
    for (let poll = 0; poll < 3; poll += 1) {
      await run.tick();
      now = new Date(now.getTime() + 60 * 60_000);
    }
    expect(scope.prepare("SELECT id FROM source").all()).toEqual([{ id: `notion:${OTHER}` }]);
    expect(run.status().counters["skipped:http-400"]).toBe(1);
    expect(run.status().failing).toBeNull();
  });

  it("does not read again what it read at that edit: a re-read of many changes costs no request and holds no budget", async () => {
    const fake = new FakeIngestConnector("notion");
    for (let i = 0; i < 250; i += 1) fake.put(page([`Seite ${String(i)}.`], "2026-11-02T08:00:00.000Z", `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`));
    let fetched = 0;
    // Always from the start, as a connector re-reading its last minute would.
    const rereading: IngestConnector = { kind: "ingest", changes: () => fake.changes(null), fetch: (ref) => ((fetched += 1), fake.fetch(ref)) };
    const run = runtime(rereading);
    await run.tick();
    await run.tick();
    expect([sourceCount(), fetched]).toEqual([250, 250]);
    fake.put(page(["Neue Seite."], "2026-11-02T08:30:00.000Z"));
    now = new Date(now.getTime() + 60 * 60_000);
    await run.tick();
    expect([sourceCount(), fetched]).toEqual([251, 251]);
  });

  it("reads once more a page read within its edit minute, so a second edit of that minute with a lost event is found", async () => {
    const fake = new FakeIngestConnector("notion");
    const edited = "2026-11-03T09:59:00.000Z";
    now = new Date("2026-11-03T09:59:20.000Z");
    fake.put(page(["Erste Fassung."], edited));
    let fetched = 0;
    const rereading: IngestConnector = { kind: "ingest", changes: () => fake.changes(null), fetch: (ref) => ((fetched += 1), fake.fetch(ref)) };
    const run = runtime(rereading);
    await run.tick();
    fake.put(page(["Zweite Fassung derselben Minute."], edited));
    now = new Date(now.getTime() + 60 * 60_000);
    await run.tick();
    expect(latest()).toBe(2);
    const afterSecond = fetched;
    now = new Date(now.getTime() + 60 * 60_000);
    await run.tick();
    expect(fetched).toBe(afterSecond);
  });

  it("counts no attempt for a passing trouble: a page unreachable for many polls is read once it answers", async () => {
    const fake = new FakeIngestConnector("notion");
    fake.put(page(["Seite hinter einer Störung."]));
    let down = true;
    const run = runtime({ kind: "ingest", changes: (cursor) => fake.changes(cursor), fetch: (ref) => (down ? Promise.reject(Object.assign(new Error("x"), { code: "unreachable" })) : fake.fetch(ref)) });
    for (let poll = 0; poll < 5; poll += 1) {
      await run.tick();
      now = new Date(now.getTime() + 60 * 60_000);
    }
    expect(run.status().counters["skipped:unreachable"]).toBeUndefined();
    down = false;
    await run.tick();
    expect(sourceCount()).toBe(1);
  });

  it("passes over one document whose passing trouble lasts a day, and reads the next", async () => {
    const fake = new FakeIngestConnector("notion");
    fake.put(page(["Seite, die nie antwortet."]));
    fake.put(page(["Seite danach."], "2026-11-02T09:00:00.000Z", OTHER));
    const run = runtime({ kind: "ingest", changes: (cursor) => fake.changes(cursor), fetch: (ref) => (ref === PAGE ? Promise.reject(Object.assign(new Error("x"), { code: "timeout" })) : fake.fetch(ref)) });
    for (let poll = 0; poll < 24; poll += 1) {
      await run.tick();
      now = new Date(now.getTime() + 60 * 60_000);
    }
    expect(sourceCount()).toBe(0);
    await run.tick();
    expect(run.status().counters["skipped:timeout"]).toBe(1);
    expect(scope.prepare("SELECT id FROM source").all()).toEqual([{ id: `notion:${OTHER}` }]);
  });

  it("runs one pass at a time: a tick during a pass joins it", async () => {
    const fake = new FakeIngestConnector("notion");
    fake.put(page(["Langsame Seite."]));
    let fetched = 0;
    const slow: IngestConnector = { kind: "ingest", changes: (cursor) => fake.changes(cursor), fetch: async (ref) => { fetched += 1; await new Promise((resolve) => setTimeout(resolve, 20)); return fake.fetch(ref); } };
    const run = runtime(slow);
    await Promise.all([run.tick(), run.tick(), run.tick()]);
    expect([fetched, sourceCount()]).toEqual([1, 1]);
  });

  it("lets a fault of the store through instead of naming it a failure of Notion", async () => {
    const fake = new FakeIngestConnector("notion");
    fake.put(page(["Seite."]));
    const run = ingestRuntime(connectorConfig, fake, { ops, scopes: stores.scopes, config, fetch: () => Promise.reject(new Error("no network")), now: () => now, release: undefined, log: silentLog, listener: { stored: () => { throw new Error("job table locked"); } } });
    await expect(run.tick()).rejects.toThrow("job table locked");
    expect(sourceCount()).toBe(0);
  });

  it("asks the connector nothing while its scope is missing", async () => {
    const fake = new FakeIngestConnector("notion");
    fake.put(page(["Wartet auf den Bereich."]));
    let asked = 0;
    const counting: IngestConnector = { kind: "ingest", changes: (cursor) => ((asked += 1), fake.changes(cursor)), fetch: (ref) => ((asked += 1), fake.fetch(ref)) };
    const run = runtime(counting, { scope: "beta" });
    addPending(ops, "connector:acme-notion", [PAGE], now);
    await run.tick();
    expect([asked, run.status().failing, run.status().pending]).toEqual([0, "scope-unavailable", 1]);
    expect(ops.prepare("SELECT count(*) AS n FROM memory_cursor WHERE stream = 'changes'").get()).toEqual({ n: 0 });
  });
});

describe("documentRequest", () => {
  const doc = (over: Partial<ForeignDocument>): ForeignDocument => ({
    id: SOURCE,
    title: "Lieferanten",
    edited_at: "2026-11-02T08:00:00.000Z",
    link: "https://www.notion.so/x",
    authors: [],
    segments: [{ n: 1, anchor: "b1", heading_path: [], text: "Text" }],
    attachments: [],
    fulltext_sha256: "0".repeat(64),
    ...over,
  });

  it("takes authors with a usable name as participants, the address lowercased, once each", () => {
    const built = documentRequest(doc({ authors: [{ name: "Anna Beispiel", user_id: "u1", email: "Anna@Example.org" }, { name: "Anna Beispiel", user_id: "u1", email: "anna@example.org" }, { name: "‮", user_id: "u2", email: null }] }), "acme", config.limits);
    expect(built.ok && built.request.participants).toEqual([{ name: "Anna Beispiel", address: "anna@example.org" }]);
  });

  it("keeps a page without text as its title, so an empty page is still a source with a version", () => {
    const built = documentRequest(doc({ segments: [] }), "acme", config.limits);
    expect(built.ok && built.request.segments).toEqual([{ start_s: 0, speaker: null, text: "Lieferanten" }]);
  });
});

describe("the heading path of a page (D402)", () => {
  const owner = "connector:acme-notion";
  const segments = (version: number) =>
    scope.prepare(version === 1 ? "SELECT text, heading_path FROM source_segment WHERE source_id = ? ORDER BY n" : "SELECT text, heading_path FROM source_version_segment WHERE source_id = ? AND version = ? ORDER BY n").all(...(version === 1 ? [SOURCE] : [SOURCE, version]));

  it("is stored with each segment, and NULL where no heading stands above it", async () => {
    const fake = new FakeIngestConnector("notion");
    fake.put({ ...page(["Lieferanten", "Lieferzeit vorher abfragen."]), headings: [[], ["Lieferanten"]] });
    await runtime(fake).tick();
    expect(segments(1)).toEqual([{ text: "Lieferanten", heading_path: null }, { text: "Lieferzeit vorher abfragen.", heading_path: '["Lieferanten"]' }]);
  });

  it("a form read before reads every page once: one with headings gets a version `headings` and no job, one without none", async () => {
    const fake = new FakeIngestConnector("notion");
    fake.put(page(["Lieferanten", "Lieferzeit vorher abfragen."]));
    fake.put(page(["Ohne Überschrift."], "2026-11-02T09:00:00.000Z", OTHER));
    const run = runtime(fake);
    await run.tick();
    expect(cursorOf(ops, owner, "format")).toBe(DOCUMENT_FORMAT);
    // As an instance before D402 left it: no form noted, and the page's headings never kept.
    dropCursor(ops, owner, "format");
    fake.restate({ ...page(["Lieferanten", "Lieferzeit vorher abfragen."]), headings: [[], ["Lieferanten"]] });
    now = new Date(now.getTime() + 5 * 60_000);
    const jobs = listener.jobs.length;
    await run.tick();
    expect(latest()).toBe(2);
    expect(scope.prepare("SELECT changes FROM source_version WHERE source_id = ?").get(SOURCE)).toEqual({ changes: '["headings"]' });
    expect(segments(2)).toEqual([{ text: "Lieferanten", heading_path: null }, { text: "Lieferzeit vorher abfragen.", heading_path: '["Lieferanten"]' }]);
    expect(scope.prepare("SELECT count(*) AS n FROM source_version WHERE source_id = ?").get(`notion:${OTHER}`)).toEqual({ n: 0 });
    expect(listener.jobs.length).toBe(jobs);
    expect(cursorOf(ops, owner, "format")).toBe(DOCUMENT_FORMAT);
    expect(cursorOf(ops, owner, "reread")).toBeNull();
    now = new Date(now.getTime() + 5 * 60_000);
    await run.tick();
    expect(latest()).toBe(2);
  });

  it("a re-read that stops part way resumes where it stopped and starts over nowhere", async () => {
    const fake = new FakeIngestConnector("notion");
    fake.put(page(["Lieferzeit vorher abfragen."]));
    const run = runtime(fake);
    await run.tick();
    dropCursor(ops, owner, "format");
    setCursorOf(ops, owner, "reread", now.toISOString(), now);
    setCursorOf(ops, owner, "changes", "1", now);
    now = new Date(now.getTime() + 5 * 60_000);
    await run.tick();
    expect(cursorOf(ops, owner, "format")).toBe(DOCUMENT_FORMAT);
    expect(latest()).toBe(1);
  });
});

describe("heading paths at the edges (D402)", () => {
  const owner = "connector:acme-notion";
  const doc = (segments: ForeignDocument["segments"]): ForeignDocument => ({
    id: SOURCE,
    title: "Lieferanten",
    edited_at: "2026-11-02T08:00:00.000Z",
    link: "https://www.notion.so/x",
    authors: [],
    segments,
    attachments: [],
    fulltext_sha256: "0".repeat(64),
  });

  it("cleans a heading of invisible and control characters, drops one that is nothing else, and still takes the page", () => {
    const built = documentRequest(
      doc([
        { n: 1, anchor: "b1", heading_path: ["​", "\u0007"], text: "Ohne Überschrift." },
        { n: 2, anchor: "b2", heading_path: ["Ein​kauf", "Liefer\u0007zeit"], text: "Lieferzeit vorher abfragen." },
      ]),
      "acme",
      config.limits,
    );
    expect(built.ok && built.request.segments).toEqual([
      { start_s: 0, speaker: null, text: "Ohne Überschrift." },
      { start_s: 0, speaker: null, text: "Lieferzeit vorher abfragen.", heading_path: ["Einkauf", "Liefer zeit"] },
    ]);
  });

  it("counts the heading path against the size of the source", () => {
    const text = "Lieferzeit vorher abfragen.";
    const limits = { segment_max_bytes: 10_000, source_max_bytes: Buffer.byteLength(text, "utf8") + 50 };
    const withPath = (heading: string) => documentRequest(doc([{ n: 1, anchor: "b1", heading_path: [heading], text }]), "acme", limits);
    expect(withPath("H".repeat(50)).ok).toBe(true);
    expect(withPath("H".repeat(51))).toEqual({ ok: false, code: "source-too-large" });
  });

  it("a webhook during the re-read reads its page once: the pass after it does not read it again", async () => {
    const fake = new FakeIngestConnector("notion");
    fake.put(page(["Lieferanten", "Lieferzeit vorher abfragen."]));
    fake.put(page(["Ohne Überschrift."], "2026-11-02T09:00:00.000Z", OTHER));
    const fetched: string[] = [];
    const counting: IngestConnector = { kind: "ingest", changes: (cursor) => fake.changes(cursor), fetch: (ref) => (fetched.push(ref), fake.fetch(ref)) };
    const run = runtime(counting);
    await run.tick();
    dropCursor(ops, owner, "format");
    fake.restate({ ...page(["Lieferanten", "Lieferzeit vorher abfragen."]), headings: [[], ["Lieferanten"]] });
    now = new Date(now.getTime() + 5 * 60_000);
    addPending(ops, owner, [PAGE], now);
    fetched.length = 0;
    await run.tick();
    expect(fetched.toSorted()).toEqual([PAGE, OTHER].toSorted());
    expect(latest()).toBe(2);
    expect(cursorOf(ops, owner, "format")).toBe(DOCUMENT_FORMAT);
  });
});

describe("a re-read and a failing Notion (D402)", () => {
  const owner = "connector:acme-notion";

  it("a re-read that fails does not try again before the poll, and finishes once it is due", async () => {
    const fake = new FakeIngestConnector("notion");
    fake.put(page(["Lieferzeit vorher abfragen."]));
    let down = false;
    let fetched = 0;
    const switching: IngestConnector = {
      kind: "ingest",
      changes: (cursor) => fake.changes(cursor),
      fetch: (ref) => ((fetched += 1), down ? Promise.reject(Object.assign(new Error("x"), { code: "unreachable" })) : fake.fetch(ref)),
    };
    const run = runtime(switching);
    await run.tick();
    dropCursor(ops, owner, "format");
    fake.restate({ ...page(["Lieferzeit vorher abfragen."]), headings: [["Lieferanten"]] });
    down = true;
    fetched = 0;
    now = new Date(now.getTime() + 5 * 60_000);
    await run.tick();
    expect([fetched, run.status().failing]).toEqual([1, "unreachable"]);
    down = false;
    for (let minute = 0; minute < 3; minute += 1) {
      now = new Date(now.getTime() + 5 * 60_000);
      await run.tick();
    }
    expect([fetched, latest(), cursorOf(ops, owner, "format")]).toEqual([1, 1, null]);
    now = new Date(now.getTime() + 60 * 60_000);
    await run.tick();
    expect([fetched, latest(), cursorOf(ops, owner, "format"), run.status().failing]).toEqual([2, 2, DOCUMENT_FORMAT, null]);
  });
});
