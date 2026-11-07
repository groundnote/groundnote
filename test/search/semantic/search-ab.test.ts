import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Db } from "../../../src/db/connection.js";
import { jsonLogger } from "../../../src/log.js";
import { NO_STAGES, type SearchStages } from "../../../src/search/search.js";
import type { EmbedderHandle } from "../../../src/search/semantic/embedder.js";
import { SemanticStage } from "../../../src/search/semantic/stage-b.js";
import { textSha256 } from "../../../src/search/semantic/text.js";
import { missingVectors, writeVectors } from "../../../src/search/semantic/vector-store.js";
import { NOW, type Stores } from "../../support/db.js";
import { addRule, run, searchScopes, SETTINGS } from "../support.js";
import { FAKE_SPEC, FakeEmbedder, fakeHandle } from "./fake-embedder.js";

const ALIASES = { vehicle: "car", automobile: "car" };

function embedAll(db: Db, embedder: FakeEmbedder): void {
  writeVectors(
    db,
    missingVectors(db, FAKE_SPEC).map((m) => ({ seq: m.seq, version: m.version, model: FAKE_SPEC.id, dims: FAKE_SPEC.dims, textSha256: textSha256(m.text), vector: embedder.vector(m.text) })),
    NOW,
  );
}

function stagesWith(handle: EmbedderHandle | null, allowed: (scope: string) => boolean = () => true): SearchStages {
  return { b: new SemanticStage({ handle, allowed, monotonic: () => 0, log: jsonLogger(() => undefined) }), c: null };
}

async function world(): Promise<{ stores: Stores; acme: Db; beta: Db; stages: SearchStages; parking: string }> {
  const { stores, acme, beta } = searchScopes();
  addRule(acme, { status: "confirmed" });
  addRule(acme, { status: "confirmed", statement: "Black hooks are out of stock until May.", keywords: ["haken"] });
  const parking = addRule(acme, { status: "confirmed", statement: "Car parking.", keywords: ["car"] });
  addRule(beta, { scope: "beta", status: "confirmed", statement: "Cars of visitors park in the yard.", keywords: ["parken"] });
  const embedder = new FakeEmbedder(FAKE_SPEC, { aliases: ALIASES });
  embedAll(acme, embedder);
  const handle = fakeHandle(embedder);
  await handle.ready;
  return { stores, acme, beta, stages: stagesWith(handle, (s) => s === "acme"), parking };
}

const stable = (r: Awaited<ReturnType<typeof run>>) => ({ query: r.query, bundles: r.bundles, abstained: r.abstained, b: r.stages.b, c: r.stages.c });

describe("search() with stage b (stages-b-c.md §7)", () => {
  it("b off: the response equals the one without any stage", async () => {
    const { stores } = await world();
    const body = { scopes: ["acme"], text: "hooks delivery time", include_proposals: true };
    const plain = await run(stores, body);
    const off = await run(stores, body, NOW, SETTINGS, stagesWith(null));
    expect(stable(off)).toEqual(stable(plain));
    expect(plain.stages.b).toEqual({ state: "off", duration_ms: null, reason: "disabled in config" });
    expect(plain.bundles.every((b) => b.head.rank.b === null && b.head.rank.rrf === null && b.head.rank.reranker === null)).toBe(true);
    expect(NO_STAGES).toEqual({ b: null, c: null });
  });

  it("adds a b-only head with found_via semantic and keeps every stage-a candidate", async () => {
    const { stores, stages, parking } = await world();
    const body = { scopes: ["acme"], text: "vehicle hooks", include_proposals: true, limit: 50 };
    const lexical = await run(stores, body);
    const both = await run(stores, body, NOW, SETTINGS, stages);
    expect(both.stages.b).toMatchObject({ state: "ran", reason: null });
    expect(both.stages.c).toEqual({ state: "off", duration_ms: null, reason: "disabled in config" });
    const refs = both.bundles.map((b) => b.head.ref);
    for (const b of lexical.bundles) expect(refs).toContain(b.head.ref);
    const semantic = both.bundles.find((b) => b.head.ref.startsWith(`rule/${parking}@`));
    expect(lexical.bundles.some((b) => b.head.ref.startsWith(`rule/${parking}@`))).toBe(false);
    expect(semantic?.head.found_via).toContain("semantic");
    expect(semantic?.head.rank.a).toBeNull();
    expect(semantic?.head.rank.b).toBeGreaterThan(0);
    expect(semantic?.head.rank.rrf).toBeGreaterThan(0);
    expect(semantic?.head.coverage).toBe(0);
    expect(semantic?.head.matched_terms).toBe(0);
    for (const b of both.bundles) {
      expect(b.head.rank.rrf).not.toBeNull();
      expect(Math.round((b.head.rank.rrf ?? 0) * 1e6) / 1e6).toBe(b.head.rank.rrf);
    }
  });

  it("aggregates stage b across scopes and logs each scope's own state", async () => {
    const { stores, stages, acme, beta } = await world();
    const r = await run(stores, { scopes: ["acme", "beta"], cross_scope: true, text: "vehicle parking" }, NOW, SETTINGS, stages);
    expect(r.stages.b.state).toBe("ran");
    expect(r.stages.b.reason).toBe("beta: provider local not allowed for this scope");
    const logged = (db: Db) => JSON.parse((db.prepare("SELECT stages FROM search_log WHERE id = ?").get(r.search_id) as { stages: string }).stages) as { b: { state: string; reason: string | null } };
    expect(logged(acme).b).toMatchObject({ state: "ran", reason: null });
    expect(logged(beta).b).toEqual({ state: "not-allowed", duration_ms: null, reason: "provider local not allowed for this scope" });
  });

  it("never puts the query text into the stage states", async () => {
    const { stores, stages, beta } = await world();
    addRule(beta, { scope: "beta", status: "confirmed", statement: "Not embedded yet." });
    const mixed: SearchStages = { b: stages.b, c: null };
    await fc.assert(
      fc.asyncProperty(fc.string({ minLength: 10, maxLength: 60 }).filter((t) => t.trim().length >= 10), async (text) => {
        const r = await run(stores, { scopes: ["acme", "beta"], cross_scope: true, text }, NOW, SETTINGS, mixed);
        expect(JSON.stringify(r.stages)).not.toContain(text.trim());
      }),
      { numRuns: 60 },
    );
  });
});
