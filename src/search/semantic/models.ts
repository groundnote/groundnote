export type Pooling = "cls" | "last_token";
export type ModelId =
  | "bge-m3"
  | "qwen3-embedding-0.6b"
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
  pooling: Pooling;
  dims: number;
  maxTokens: number;
  queryPrefix: string;
  documentPrefix: string;
}

/**
 * Hashes and sizes were taken once from the pinned revision (docs/search/stages-b-c.md §5.1). The
 * Qwen query instruction is the exact text of the measurement; changing it needs a new measurement.
 */
export const MODELS: Readonly<Record<ModelId, ModelSpec>> = {
  "bge-m3": {
    id: "bge-m3",
    repo: "Xenova/bge-m3",
    revision: "4de13258303883538bd53b696b452bf8099f0858",
    dtype: "q8",
    files: [
      { path: "config.json", sha256: "734a79bf12d388c1467a4e3ab625f45de7f6906cffcfb93a1eca1787504bed95", bytes: 770 },
      { path: "onnx/model_quantized.onnx", sha256: "0826f8c1ab9edf1801db86c61919d4d108e8bfc0b809ec823ad366882ff0b77d", bytes: 569_694_530 },
      { path: "tokenizer_config.json", sha256: "7e4c1cc848840aeccdd763458c18dd525eb0f795c992e00ebe9c28554e7db2d4", bytes: 1173 },
      { path: "tokenizer.json", sha256: "6710678b12670bc442b99edc952c4d996ae309a7020c1fa0096dd245c2faf790", bytes: 17_082_821 },
    ],
    pooling: "cls",
    dims: 1024,
    maxTokens: 512,
    queryPrefix: "",
    documentPrefix: "",
  },
  "qwen3-embedding-0.6b": {
    id: "qwen3-embedding-0.6b",
    repo: "onnx-community/Qwen3-Embedding-0.6B-ONNX",
    revision: "c25a394dd583836952667c12f008335071b3f43d",
    dtype: "q8",
    files: [
      { path: "config.json", sha256: "66a10929782f3c9a3cd5dec90e2a95c60e05736134a63cd54479eeae80bed175", bytes: 1576 },
      { path: "generation_config.json", sha256: "fee0047318130fedb7890a7b15731699a022bb918432b4be2a795e7ccfda7f73", bytes: 122 },
      { path: "onnx/model_quantized.onnx", sha256: "87cd124e0ef1fd1f223ebc283efccbaeac386d0b08344701c46975d0657b591f", bytes: 613_527_631 },
      { path: "tokenizer_config.json", sha256: "977648852447cb6587327ff3205b0a84cf2fc9f05621d6c8e88a497caafab2e1", bytes: 9731 },
      { path: "tokenizer.json", sha256: "def76fb086971c7867b829c23a26261e38d9d74e02139253b38aeb9df8b4b50a", bytes: 11_423_705 },
    ],
    pooling: "last_token",
    dims: 1024,
    maxTokens: 512,
    queryPrefix: "Instruct: Given a question or message, retrieve stored business rules that are relevant to it\nQuery: ",
    documentPrefix: "",
  },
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
    pooling: "cls",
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
    pooling: "cls",
    dims: 384,
    maxTokens: 512,
    queryPrefix: "",
    documentPrefix: "",
  },
};

export function modelSpec(id: ModelId): ModelSpec {
  return MODELS[id];
}
