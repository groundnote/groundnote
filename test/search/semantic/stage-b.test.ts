import { describe, expect, it } from "vitest";
import type { Db } from "../../../src/db/connection.js";
import { jsonLogger } from "../../../src/log.js";
import { EmbedderBusyError, type EmbedderHandle } from "../../../src/search/semantic/embedder.js";
import { SEMANTIC_DEADLINE_MS, SEMANTIC_MIN_COSINE, SemanticStage } from "../../../src/search/semantic/stage-b.js";
import { textSha256 } from "../../../src/search/semantic/text.js";
import { missingVectors, writeVectors } from "../../../src/search/semantic/vector-store.js";
import type { StageQuery } from "../../../src/search/stage.js";
import { NOW } from "../../support/db.js";
import { addRule, searchScopes } from "../support.js";
import { FAKE_SPEC, FakeEmbedder, fakeHandle, loadingHandle } from "./fake-embedder.js";

const QUERY: StageQuery = { text: "delivery time hooks", terms: [], variants: {}, includeProposals: true, proactive: false };

function embedAll(db: Db, embedder: FakeEmbedder, limit = Infinity): void {
  const rows = missingVectors(db, FAKE_SPEC).slice(0, limit);
  writeVectors(
    db,
    rows.map((m) => ({ seq: m.seq, version: m.version, model: FAKE_SPEC.id, dims: FAKE_SPEC.dims, textSha256: textSha256(m.text), vector: embedder.vector(m.text) })),
    NOW,
  );
}

function stage(
  handle: EmbedderHandle | null,
  opts: { allowed?: (s: string) => boolean; clock?: () => number; logs?: string[]; endianness?: "LE" | "BE" } = {},
): SemanticStage {
  const logs = opts.logs ?? [];
  return new SemanticStage({
    handle,
    allowed: opts.allowed ?? (() => true),
    monotonic: opts.clock ?? (() => 0),
    log: jsonLogger((line) => logs.push(line)),
    ...(opts.endianness === undefined ? {} : { endianness: opts.endianness }),
  });
}

async function runOnce(s: SemanticStage, db: Db, scope = "acme", deadline = SEMANTIC_DEADLINE_MS) {
  const request = s.start({ query: QUERY, deadline, signal: new AbortController().signal });
  return request.run({ scope, db, candidates: [] });
}

describe("stage b states (stages-b-c.md §9)", () => {
  it("off without a handle, not-allowed without provider local", async () => {
    expect(stage(null).availability("acme")).toEqual({ state: "off", duration_ms: null, reason: "disabled in config" });
    const handle = fakeHandle(new FakeEmbedder());
    await handle.ready;
    expect(stage(handle, { allowed: () => false }).availability("acme")).toEqual({
      state: "not-allowed",
      duration_ms: null,
      reason: "provider local not allowed for this scope",
    });
  });

  it("names each load failure and the loading state", async () => {
    const cases = [
      ["package-missing", "package @huggingface/transformers not installed"],
      ["model-missing", "model granite-embedding-311m-multilingual-r2 not downloaded (groundnote model fetch)"],
      ["checksum-mismatch", "model granite-embedding-311m-multilingual-r2 files do not match their checksums"],
      ["model-dir-symlink", "model directory contains a symlink"],
      ["model-dir-owner", "model directory is not owned by this user"],
      ["model-dir-writable", "model directory is group- or world-writable"],
      ["model-dir-parent", "a parent of the model directory is not owned by root or this user, or writable by others"],
      ["model-dir-unreadable", "model directory cannot be checked"],
      ["load-error", "embedding error"],
    ] as const;
    for (const [reason, text] of cases) {
      const handle = fakeHandle({ ok: false, reason, detail: "x" });
      await handle.ready;
      expect(stage(handle).availability("acme")).toEqual({ state: "failed", duration_ms: null, reason: text });
    }
    expect(stage(loadingHandle()).availability("acme")).toEqual({ state: "failed", duration_ms: null, reason: "model granite-embedding-311m-multilingual-r2 is loading" });
  });

  it("fails on an empty index, reports an incomplete one and runs on a complete one", async () => {
    const { acme, beta } = searchScopes();
    for (let i = 0; i < 3; i++) addRule(acme, { status: "confirmed", statement: `Delivery time hooks ${String(i)}.` });
    const embedder = new FakeEmbedder();
    const handle = fakeHandle(embedder);
    await handle.ready;
    const s = stage(handle);
    expect(await runOnce(s, acme)).toEqual({ state: "failed", reason: "index empty: 0 of 3 rules embedded, indexing in background" });
    embedAll(acme, embedder, 2);
    const partial = await runOnce(s, acme);
    expect(partial).toMatchObject({ state: "ran", reason: "index incomplete: 1 of 3 rules (33 %) not embedded yet" });
    embedAll(acme, embedder);
    const full = await runOnce(s, acme);
    expect(full.state).toBe("ran");
    expect(full.reason).toBeNull();
    expect(full.state === "ran" ? full.candidates.map((c) => c.scope) : []).toEqual(["acme", "acme", "acme"]);
    // an empty scope has nothing to miss
    expect(await runOnce(s, beta, "beta")).toEqual({ state: "ran", reason: null, candidates: [] });
  });

  it(`keeps only neighbours with a cosine of at least ${String(SEMANTIC_MIN_COSINE)}`, async () => {
    const { acme } = searchScopes();
    const near = addRule(acme, { status: "confirmed", statement: "Delivery time of hooks." });
    addRule(acme, { status: "confirmed", statement: "Visitors park their cars behind the hall in the yard.", keywords: ["parken"] });
    const embedder = new FakeEmbedder();
    embedAll(acme, embedder);
    const handle = fakeHandle(embedder);
    await handle.ready;
    const r = await runOnce(stage(handle), acme);
    expect(r.state === "ran" ? r.candidates.map((c) => c.ruleId) : null).toEqual([near]);
    expect(r.state === "ran" && r.candidates.every((c) => c.score >= SEMANTIC_MIN_COSINE)).toBe(true);
  });

  it("uses a query vector that is ready although the deadline passed while stage a ran", async () => {
    const { acme } = searchScopes();
    addRule(acme, { status: "confirmed", statement: "Delivery time 1." });
    const embedder = new FakeEmbedder();
    embedAll(acme, embedder);
    const handle = fakeHandle(embedder);
    await handle.ready;
    let clock = 0;
    const s = stage(handle, { clock: () => clock });
    const request = s.start({ query: QUERY, deadline: SEMANTIC_DEADLINE_MS, signal: new AbortController().signal });
    clock = 5 * SEMANTIC_DEADLINE_MS;
    expect(await request.run({ scope: "acme", db: acme, candidates: [] })).toMatchObject({ state: "ran", reason: null });
    const slow = stage(fakeHandle(new FakeEmbedder(FAKE_SPEC, { delayMs: 50 })), { clock: () => clock });
    await new Promise((r) => setTimeout(r, 0));
    clock = 0;
    const late = slow.start({ query: QUERY, deadline: SEMANTIC_DEADLINE_MS, signal: new AbortController().signal });
    clock = 5 * SEMANTIC_DEADLINE_MS;
    expect(await late.run({ scope: "acme", db: acme, candidates: [] })).toEqual({ state: "failed", reason: `deadline of ${String(SEMANTIC_DEADLINE_MS)} ms exceeded` });
  });

  it("does not run on a big-endian host, without refusing to start", async () => {
    const { acme } = searchScopes();
    const handle = fakeHandle(new FakeEmbedder());
    await handle.ready;
    const s = stage(handle, { endianness: "BE" });
    expect(s.availability("acme")).toEqual({ state: "failed", duration_ms: null, reason: "vector store needs a little-endian host" });
    expect(await runOnce(s, acme)).toEqual({ state: "failed", reason: "vector store needs a little-endian host" });
  });

  it("fails at the deadline, when the embedder is busy and on an embedding error (logged without text)", async () => {
    const { acme } = searchScopes();
    addRule(acme, { status: "confirmed" });
    const ready = new FakeEmbedder();
    embedAll(acme, ready);

    let now = 0;
    const slow = fakeHandle(new FakeEmbedder(FAKE_SPEC, { delayMs: 50 }));
    await slow.ready;
    const late = stage(slow, { clock: () => now }).start({ query: QUERY, deadline: SEMANTIC_DEADLINE_MS, signal: new AbortController().signal });
    now = SEMANTIC_DEADLINE_MS + 1;
    expect(await late.run({ scope: "acme", db: acme, candidates: [] })).toEqual({ state: "failed", reason: `deadline of ${String(SEMANTIC_DEADLINE_MS)} ms exceeded` });

    const busy = fakeHandle(new FakeEmbedder(FAKE_SPEC, { fail: new EmbedderBusyError() }));
    await busy.ready;
    expect(await runOnce(stage(busy), acme)).toEqual({ state: "failed", reason: "embedder busy" });

    const logs: string[] = [];
    const broken = fakeHandle(new FakeEmbedder(FAKE_SPEC, { fail: new RangeError("tensor broke") }));
    await broken.ready;
    expect(await runOnce(stage(broken, { logs }), acme)).toEqual({ state: "failed", reason: "embedding error" });
    expect(logs.join("")).toContain("RangeError");
    expect(logs.join("")).not.toContain(QUERY.text);
  });

  it("embeds the query once for several scopes, with the query kind", async () => {
    const { acme, beta } = searchScopes();
    addRule(acme, { status: "confirmed" });
    addRule(beta, { scope: "beta", status: "confirmed" });
    const embedder = new FakeEmbedder();
    embedAll(acme, embedder);
    embedAll(beta, embedder);
    const handle = fakeHandle(embedder);
    await handle.ready;
    const request = stage(handle).start({ query: QUERY, deadline: SEMANTIC_DEADLINE_MS, signal: new AbortController().signal });
    const [a, b] = await Promise.all([request.run({ scope: "acme", db: acme, candidates: [] }), request.run({ scope: "beta", db: beta, candidates: [] })]);
    expect(a.state).toBe("ran");
    expect(b.state).toBe("ran");
    expect(embedder.calls).toEqual([{ texts: [QUERY.text], kind: "query" }]);
  });
});

describe("stage b readiness for GET /v1/status", () => {
  it("is off without a handle or without a scope allowing local, loading, failed or on by the model state", async () => {
    expect(stage(null).readiness(["acme"])).toBe("off");
    const ready = fakeHandle(new FakeEmbedder());
    await ready.ready;
    expect(stage(ready, { allowed: (s) => s === "beta" }).readiness(["acme"])).toBe("off");
    expect(stage(ready, { allowed: (s) => s === "beta" }).readiness(["acme", "beta"])).toBe("on");
    expect(stage(loadingHandle()).readiness(["acme"])).toBe("loading");
    const failed = fakeHandle({ ok: false, reason: "model-missing", detail: "config.json" });
    await failed.ready;
    expect(stage(failed).readiness(["acme"])).toBe("failed");
    expect(stage(ready, { endianness: "BE" }).readiness(["acme"])).toBe("failed");
  });
});
