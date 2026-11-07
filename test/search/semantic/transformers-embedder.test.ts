import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { MODELS } from "../../../src/search/semantic/models.js";
import { loadTransformersEmbedder, poolBatch } from "../../../src/search/semantic/transformers-embedder.js";
import { tempDir } from "../../support/db.js";

function installed(): boolean {
  try {
    createRequire(import.meta.url).resolve("@huggingface/transformers");
    return true;
  } catch {
    return false;
  }
}

const HAS_PACKAGE = installed();
const MODEL_DIR = process.env.GROUNDNOTE_TEST_MODEL_DIR;

describe("poolBatch", () => {
  const spec = { ...MODELS["qwen3-embedding-0.6b"], dims: 2 };

  it("pools each text of a padded batch at its own last attended token", () => {
    // batch 2 × length 3 × dims 2; text 0 right-padded (mask 1 1 0), text 1 left-padded (mask 0 1 1)
    const output = { dims: [2, 3, 2], data: new Float32Array([1, 0, 0, 1, 9, 9, 9, 9, 3, 4, 0, 2]) };
    const mask = { dims: [2, 3], data: new BigInt64Array([1n, 1n, 0n, 0n, 1n, 1n]) };
    expect(poolBatch(output, mask, spec).map((v) => [...v])).toEqual([[0, 1], [0, 1]]);
    // CLS models pad on the right
    const right = { dims: [2, 3], data: new BigInt64Array([1n, 1n, 0n, 1n, 0n, 0n]) };
    expect(poolBatch(output, right, { ...spec, pooling: "cls" }).map((v) => [...v])).toEqual([[1, 0], [Math.SQRT1_2, Math.SQRT1_2].map((x) => Math.fround(x))]);
  });

  it("refuses an output of another dimension", () => {
    expect(() => poolBatch({ dims: [1, 1, 3], data: new Float32Array(3) }, { dims: [1, 1], data: [1] }, spec)).toThrow(/does not fit 2 dimensions/);
  });
});

describe.skipIf(!HAS_PACKAGE)("loadTransformersEmbedder without model files", () => {
  it("reports missing files without loading the library's model", async () => {
    const result = await loadTransformersEmbedder(MODELS["bge-m3"], tempDir("groundnote-model-"));
    expect(result).toMatchObject({ ok: false, reason: "model-missing" });
  });

  it("reports files that do not match as a checksum mismatch", async () => {
    const dir = tempDir("groundnote-model-");
    const spec = MODELS["bge-m3"];
    for (const file of spec.files) {
      const path = join(dir, spec.repo, file.path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "not the model");
    }
    expect(await loadTransformersEmbedder(spec, dir)).toMatchObject({ ok: false, reason: "checksum-mismatch" });
  });
});

/** Manual: GROUNDNOTE_TEST_MODEL_DIR=<model dir> pnpm vitest run test/search/semantic/transformers-embedder.test.ts (never in CI). */
describe.skipIf(!HAS_PACKAGE || MODEL_DIR === undefined)("bge-m3 from GROUNDNOTE_TEST_MODEL_DIR", () => {
  it("embeds normalized vectors whose cosine follows the meaning", async () => {
    const loaded = await loadTransformersEmbedder(MODELS["bge-m3"], MODEL_DIR ?? "");
    if (!loaded.ok) throw new Error(`${loaded.reason}: ${loaded.detail}`);
    const [query] = await loaded.embedder.embed(["Wie lange dauert die Lieferung?"], "query");
    const docs = await loaded.embedder.embed(["Die Lieferzeit beträgt zwei Wochen.", "Parkplätze sind hinter der Halle."], "document");
    const dot = (a: Float32Array, b: Float32Array): number => a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0);
    if (query === undefined || docs[0] === undefined || docs[1] === undefined) throw new Error("missing vectors");
    expect(query).toHaveLength(1024);
    expect(dot(query, query)).toBeCloseTo(1, 4);
    expect(dot(query, docs[0])).toBeGreaterThan(dot(query, docs[1]));
  }, 120_000);
});
