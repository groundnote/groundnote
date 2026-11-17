import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MODELS, type ModelSpec } from "../../../src/search/semantic/models.js";
import { loadTransformersEmbedder } from "../../../src/search/semantic/transformers-embedder.js";
import { tempDir } from "../../support/db.js";

const lib = vi.hoisted(() => ({
  env: {},
  tokenizer: vi.fn(() => Promise.resolve(() => ({}))),
  model: vi.fn(() => Promise.resolve(() => Promise.resolve({}))),
}));

vi.mock("@huggingface/transformers", () => ({
  env: lib.env,
  // the loader wants the library's classes (functions) and calls their static from_pretrained
  AutoTokenizer: Object.assign(() => undefined, { from_pretrained: lib.tokenizer }),
  AutoModel: Object.assign(() => undefined, { from_pretrained: lib.model }),
}));

/** The spec with its files replaced by small ones written to `dir`, hashed for real. */
function writtenSpec(base: ModelSpec, dir: string): ModelSpec {
  const files = base.files.map((f) => {
    const body = `stand-in for ${f.path}`;
    const path = join(dir, base.repo, f.path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    return { path: f.path, sha256: createHash("sha256").update(body).digest("hex"), bytes: Buffer.byteLength(body) };
  });
  return { ...base, files };
}

describe("loadTransformersEmbedder options", () => {
  beforeEach(() => {
    lib.model.mockClear();
  });

  it("opens the pinned ONNX file of a granite model by name, never the unhashed model.onnx", async () => {
    const dir = tempDir("groundnote-model-");
    const spec = writtenSpec(MODELS["granite-embedding-97m-multilingual-r2"], dir);
    expect(await loadTransformersEmbedder(spec, dir)).toMatchObject({ ok: true });
    expect(lib.model).toHaveBeenCalledWith(spec.repo, expect.objectContaining({ model_file_name: "model_quint8_avx2", dtype: "fp32", local_files_only: true }));
  });

  it("passes no file name for a spec that names none", async () => {
    const dir = tempDir("groundnote-model-");
    const { id, repo, revision, files, dims, maxTokens } = MODELS["granite-embedding-311m-multilingual-r2"];
    const spec = writtenSpec({ id, repo, revision, dtype: "q8", files, dims, maxTokens, queryPrefix: "", documentPrefix: "" }, dir);
    expect(await loadTransformersEmbedder(spec, dir)).toMatchObject({ ok: true });
    expect(lib.model).toHaveBeenCalledWith(spec.repo, expect.not.objectContaining({ model_file_name: expect.anything() as unknown }));
  });
});
