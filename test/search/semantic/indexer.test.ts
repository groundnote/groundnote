import { describe, expect, it, vi } from "vitest";
import { ScopeStore } from "../../../src/db/scope-store.js";
import { jsonLogger } from "../../../src/log.js";
import { startVectorIndexer, type VectorIndexer } from "../../../src/search/semantic/indexer.js";
import { MODELS, type ModelSpec } from "../../../src/search/semantic/models.js";
import { textSha256 } from "../../../src/search/semantic/text.js";
import { missingVectors, searchable, writeVectors } from "../../../src/search/semantic/vector-store.js";
import type { Db } from "../../../src/db/connection.js";
import type { EmbedKind } from "../../../src/search/semantic/embedder.js";
import { insert, NOW, openStores, tempDir, type Stores } from "../../support/db.js";
import { addRule, searchScopes } from "../support.js";
import { FAKE_SPEC, FakeEmbedder, fakeHandle, loadingHandle } from "./fake-embedder.js";

function indexer(stores: Stores, embedder: FakeEmbedder, spec: ModelSpec = FAKE_SPEC, scopes = ["acme"]): VectorIndexer {
  return startVectorIndexer({
    handle: fakeHandle(embedder, spec),
    scopes,
    exists: (s) => stores.scopes.exists(s),
    open: (s) => stores.scopes.open(s),
    now: () => NOW,
    log: jsonLogger(() => undefined),
    debounceMs: 20,
  });
}

/** Fails the first `failures` document batches. */
class FlakyEmbedder extends FakeEmbedder {
  constructor(private failures: number) {
    super();
  }

  override embed(texts: readonly string[], kind: EmbedKind, signal?: AbortSignal): Promise<Float32Array[]> {
    if (kind === "document" && this.failures > 0) {
      this.failures -= 1;
      return Promise.reject(new Error(`inference failed on ${texts.join(" ")}`));
    }
    return super.embed(texts, kind, signal);
  }
}

function vectorCount(db: Db, ruleId: string): number {
  const { n } = db.prepare("SELECT count(*) AS n FROM vec_rule WHERE seq = (SELECT seq FROM rule WHERE id = ?)").get(ruleId) as { n: number };
  return n;
}

/** A rejected version written straight into the table, as before the reject path deleted vectors. */
function rejectWithoutReindex(db: Db, ruleId: string): void {
  const current = db.prepare("SELECT * FROM current_version WHERE rule_id = ?").get(ruleId) as Record<string, string | number | null>;
  insert(db, "rule_version", { ...current, version: Number(current.version) + 1, status: "rejected", reason: "wrong", changed_at: "2026-10-03T08:00:00Z" });
}

const settled = (ix: VectorIndexer, scope = "acme") => vi.waitFor(() => {
  expect(ix.status(scope).running).toBe(false);
});

describe("VectorIndexer (stages-b-c.md §5.3)", () => {
  it("catches up every current version at start, in batches of documents", async () => {
    const { stores, acme } = searchScopes();
    for (let i = 0; i < 10; i++) addRule(acme, { status: "confirmed", statement: `Rule number ${String(i)} applies here.` });
    const embedder = new FakeEmbedder();
    const ix = indexer(stores, embedder);
    await vi.waitFor(() => {
      expect(ix.status("acme")).toEqual({ total: 10, embedded: 10, otherModel: 0, passages: { total: 0, embedded: 0 }, running: false, lastError: null });
    });
    expect(embedder.calls.map((c) => [c.kind, c.texts.length])).toEqual([["document", 8], ["document", 2]]);
    await ix.stop();
  });

  it("debounces notifications into one pass after the last write", async () => {
    const { stores, acme } = searchScopes();
    addRule(acme, { status: "confirmed" });
    const embedder = new FakeEmbedder();
    const ix = indexer(stores, embedder);
    await vi.waitFor(() => {
      expect(ix.status("acme").embedded).toBe(1);
    });
    addRule(acme, { status: "confirmed", statement: "A second rule." });
    for (let i = 0; i < 5; i++) ix.notify("acme");
    await vi.waitFor(() => {
      expect(ix.status("acme").embedded).toBe(2);
    });
    expect(embedder.calls).toHaveLength(2);
    await ix.stop();
  });

  it("re-embeds rows of another model after a model change", async () => {
    const { stores, acme } = searchScopes();
    addRule(acme, { status: "confirmed" });
    addRule(acme, { status: "confirmed", statement: "Another rule." });
    const other: ModelSpec = { ...MODELS["granite-embedding-97m-multilingual-r2"], dims: FAKE_SPEC.dims };
    const first = indexer(stores, new FakeEmbedder(other), other);
    await vi.waitFor(() => {
      expect(first.status("acme").embedded).toBe(2);
    });
    await first.stop();
    const second = indexer(stores, new FakeEmbedder());
    expect(second.status("acme").otherModel).toBe(2);
    await vi.waitFor(() => {
      expect(second.status("acme")).toMatchObject({ embedded: 2, otherModel: 0 });
    });
    await second.stop();
  });

  it("re-embeds the 1024-dimension vectors of the removed bge-m3 in the background at start (D443)", async () => {
    const { stores, acme } = searchScopes();
    addRule(acme, { status: "confirmed" });
    addRule(acme, { status: "confirmed", statement: "Another rule." });
    const old = missingVectors(acme, FAKE_SPEC).map((m) => ({ seq: m.seq, version: m.version, model: "bge-m3", dims: 1024, textSha256: textSha256(m.text), vector: new Float32Array(1024).fill(1 / 32) }));
    expect(writeVectors(acme, old, NOW)).toEqual({ written: 2, discarded: 0 });
    const ix = indexer(stores, new FakeEmbedder());
    expect(ix.status("acme").otherModel).toBe(2);
    await vi.waitFor(() => {
      expect(ix.status("acme")).toMatchObject({ embedded: 2, otherModel: 0 });
    });
    expect(acme.prepare("SELECT DISTINCT model, dims FROM vec_rule").all()).toEqual([{ model: FAKE_SPEC.id, dims: FAKE_SPEC.dims }]);
    await ix.stop();
  });

  it("rebuilds in place: the old vectors keep serving until replaced", async () => {
    const { stores, acme } = searchScopes();
    addRule(acme, { status: "confirmed" });
    addRule(acme, { status: "confirmed", statement: "Another rule." });
    const embedder = new FakeEmbedder(FAKE_SPEC, { delayMs: 30 });
    const ix = indexer(stores, embedder);
    await vi.waitFor(() => {
      expect(ix.status("acme").embedded).toBe(2);
    });
    await settled(ix);
    expect(ix.rebuild("acme")).toEqual({ queued: 2 });
    expect(ix.status("acme").running).toBe(true);
    expect(searchable(acme, FAKE_SPEC)).toEqual({ total: 2, embedded: 2 });
    await settled(ix);
    expect(embedder.calls.map((c) => c.texts.length)).toEqual([2, 2]);
    expect(ix.rebuild("beta")).toEqual({ queued: 0 });
    await ix.stop();
  });

  it("stop waits for the running pass and ignores later notifications; scopes not created are skipped", async () => {
    const stores = openStores(tempDir("groundnote-ix-"));
    const embedder = new FakeEmbedder();
    const ix = indexer(stores, embedder, FAKE_SPEC, ["acme"]);
    await ix.stop();
    ix.notify("acme");
    await new Promise((r) => setTimeout(r, 40));
    expect(embedder.calls).toEqual([]);
  });

  it("a failed batch is remembered, the rest of the pass goes on, and a retry after the backoff catches up", async () => {
    const { stores, acme } = searchScopes();
    for (let i = 0; i < 10; i++) addRule(acme, { status: "confirmed", statement: `Rule number ${String(i)} applies here.` });
    const embedder = new FlakyEmbedder(1);
    const logs: string[] = [];
    const ix = startVectorIndexer({
      handle: fakeHandle(embedder),
      scopes: ["acme"],
      exists: (s) => stores.scopes.exists(s),
      open: (s) => stores.scopes.open(s),
      now: () => NOW,
      log: jsonLogger((line) => logs.push(line)),
      backoffMs: [200],
    });
    await vi.waitFor(() => {
      expect(ix.status("acme")).toMatchObject({ embedded: 2, running: false, lastError: "embedding error in 1 batch(es), retrying" });
    });
    expect(logs.map((l) => JSON.parse(l) as Record<string, unknown>)).toEqual([expect.objectContaining({ event: "vector-index-error", scope: "acme", name: "Error" })]);
    expect(logs.join("")).not.toContain("Rule number");
    await vi.waitFor(() => {
      expect(ix.status("acme")).toMatchObject({ embedded: 10, lastError: null });
    });
    expect(embedder.calls.map((c) => c.texts.length)).toEqual([2, 8]);
    await ix.stop();
  });

  it("stop does not wait for a model that is still loading", async () => {
    const { stores } = searchScopes();
    const ix = startVectorIndexer({
      handle: loadingHandle(),
      scopes: ["acme"],
      exists: (s) => stores.scopes.exists(s),
      open: (s) => stores.scopes.open(s),
      now: () => NOW,
      log: jsonLogger(() => undefined),
    });
    await ix.stop();
  });

  it("deletes the vectors of rules rejected before the reject path deleted them", async () => {
    const { stores, acme } = searchScopes();
    const kept = addRule(acme, { status: "confirmed" });
    const gone = addRule(acme, { status: "proposed", statement: "A proposal that gets rejected." });
    const embedder = new FakeEmbedder();
    const first = indexer(stores, embedder);
    await vi.waitFor(() => {
      expect(first.status("acme").embedded).toBe(2);
    });
    await first.stop();
    rejectWithoutReindex(acme, gone);
    expect(vectorCount(acme, gone)).toBe(1);
    const second = indexer(stores, embedder);
    await vi.waitFor(() => {
      expect(vectorCount(acme, gone)).toBe(0);
    });
    expect(vectorCount(acme, kept)).toBe(1);
    await second.stop();
  });

  it("ScopeStore.recordWrite calls the write listener after the commit", () => {
    const seen: string[] = [];
    const stores = openStores(tempDir("groundnote-ix-"));
    const listening = new ScopeStore({
      dataDir: stores.dataDir,
      scopes: ["acme"],
      ops: stores.ops,
      now: () => NOW,
      log: jsonLogger(() => undefined),
      onWrite: (scope) => seen.push(scope),
    });
    listening.create("acme");
    listening.recordWrite("acme");
    expect(seen).toEqual(["acme"]);
    listening.close();
  });
});
