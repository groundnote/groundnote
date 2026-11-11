import { describe, expect, it } from "vitest";
import { MODELS, modelSpec } from "../../../src/search/semantic/models.js";

describe("model table", () => {
  it.each(Object.values(MODELS))("$id: pinned revision, hashes, sizes and shape", (spec) => {
    expect(modelSpec(spec.id)).toBe(spec);
    expect(spec.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(spec.repo).toMatch(/^[\w.-]+\/[\w.-]+$/);
    expect(spec.files.length).toBeGreaterThan(0);
    for (const file of spec.files) {
      expect(file.sha256, file.path).toMatch(/^[0-9a-f]{64}$/);
      expect(Number.isSafeInteger(file.bytes) && file.bytes > 0, file.path).toBe(true);
      expect(file.path, file.path).not.toMatch(/(^|\/)\.\.(\/|$)|^\//);
    }
    expect(new Set(spec.files.map((f) => f.path)).size).toBe(spec.files.length);
    // the ONNX file transformers.js opens: `model_file_name`, else `model` with the dtype suffix
    const suffix = { q8: "_quantized", fp16: "_fp16", fp32: "" }[spec.dtype];
    const onnx = `onnx/${spec.modelFileName ?? "model"}${suffix}.onnx`;
    expect(spec.files.map((f) => f.path)).toEqual(expect.arrayContaining(["config.json", "tokenizer.json", "tokenizer_config.json", onnx]));
    expect(["cls", "last_token"]).toContain(spec.pooling);
    expect(spec.dims).toBeGreaterThan(0);
    expect(spec.maxTokens).toBe(512);
    // a quantized graph either way: q8 by name, or IBM's quint8 file under its own name
    expect(spec.dtype === "q8" || (spec.dtype === "fp32" && spec.modelFileName?.includes("quint8") === true)).toBe(true);
    expect(spec.documentPrefix).toBe("");
  });

  it("keeps the measured query prefixes", () => {
    expect(MODELS["bge-m3"].queryPrefix).toBe("");
    expect(MODELS["qwen3-embedding-0.6b"].queryPrefix).toBe(
      "Instruct: Given a question or message, retrieve stored business rules that are relevant to it\nQuery: ",
    );
  });
});
