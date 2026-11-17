export type ModelId =
  | "granite-embedding-311m-multilingual-r2"
  | "granite-embedding-97m-multilingual-r2";

export interface ModelFile {
  /** Relative to `<model dir>/<repo>/`, as transformers.js reads it. */
  path: string;
  sha256: string;
  bytes: number;
}

export interface ModelSpec {
  /** Config value of `search.semantic.model`, stored with every rule vector. */
  id: ModelId;
  /** Hugging Face repository and the pinned commit the files were hashed from. */
  repo: string;
  revision: string;
  dtype: "q8" | "fp32" | "fp16";
  /**
   * transformers.js `model_file_name` where the ONNX file is not `onnx/model<dtype suffix>.onnx`
   * (IBM ships `model_quint8_avx2.onnx`; with dtype `fp32` the suffix is empty).
   */
  modelFileName?: string;
  files: readonly ModelFile[];
  dims: number;
  maxTokens: number;
  queryPrefix: string;
  documentPrefix: string;
}

/**
 * Hashes and sizes were taken once from the pinned revision (docs/search/stages-b-c.md §5.1). Every
 * model pools the CLS token; models of Chinese origin are not offered (docs/abweichungen.md D443).
 */
export const MODELS: Readonly<Record<ModelId, ModelSpec>> = {
  "granite-embedding-311m-multilingual-r2": {
    id: "granite-embedding-311m-multilingual-r2",
    repo: "ibm-granite/granite-embedding-311m-multilingual-r2",
    revision: "44399559930365213510b1ee2eb15ded83374f0e",
    dtype: "fp32",
    modelFileName: "model_quint8_avx2",
    files: [
      { path: "config.json", sha256: "e1e3fc842a8e0537e25d6e4c93879698b92ae96722e8c162bef334b57978a3b0", bytes: 1191 },
      { path: "onnx/model_quint8_avx2.onnx", sha256: "f1fdd44e7e1ac51f12ab7957c7bd092e064d596c288513bf9d326842f669edee", bytes: 313_421_909 },
      { path: "tokenizer_config.json", sha256: "7947bdf0378520e69ca412b8c4dacd1cffa8aef099f851fdd5c65aa27c6b36a0", bytes: 1_155_500 },
      { path: "tokenizer.json", sha256: "0087c868b33bad550a78a08d19798cfd7f713cde4f020803b8f51f405503e15f", bytes: 33_384_821 },
    ],
    dims: 768,
    maxTokens: 512,
    queryPrefix: "",
    documentPrefix: "",
  },
  "granite-embedding-97m-multilingual-r2": {
    id: "granite-embedding-97m-multilingual-r2",
    repo: "ibm-granite/granite-embedding-97m-multilingual-r2",
    revision: "835ad14087e140460703cf0fae09f97d469d65c2",
    dtype: "fp32",
    modelFileName: "model_quint8_avx2",
    files: [
      { path: "config.json", sha256: "de948b0bdc6f356afad7a84b276d8dd7e7fe10fb9add1bb5e610621c28e41ebc", bytes: 1216 },
      { path: "onnx/model_quint8_avx2.onnx", sha256: "a6022dd8220ea6f6595562a1328ee216f4a94faa55362f2f4747c80f1e78772e", bytes: 98_247_878 },
      { path: "tokenizer_config.json", sha256: "6ed69389e30a8ecabfce2f9ebcdf0c908b34056f24d994340f2f216521c057d5", bytes: 12_860 },
      { path: "tokenizer.json", sha256: "4f2842d568e2724370aec203652a42ac783c7937f8347a1a2cc7506d71f1582f", bytes: 25_301_672 },
    ],
    dims: 384,
    maxTokens: 512,
    queryPrefix: "",
    documentPrefix: "",
  },
};

export function modelSpec(id: ModelId): ModelSpec {
  return MODELS[id];
}
