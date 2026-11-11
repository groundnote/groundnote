import { EmbedQueue, pool, type Embedder, type EmbedderLoad, type EmbedderLoader, type EmbedKind } from "./embedder.js";
import { verifyModelFiles } from "./model-files.js";
import type { ModelSpec } from "./models.js";

/**
 * The only module that loads `@huggingface/transformers` (docs/search/stages-b-c.md §3, §5.2). The
 * package is an optional dependency: it is imported dynamically by a name the compiler does not
 * resolve, so the build and the lexical-only install work without it. Model files come only from
 * `<model dir>/<repo>/`, checked against their SHA-256 before the library reads them.
 */
const PACKAGE = "@huggingface/transformers";

/** The part of the library this module uses, checked at runtime instead of typed from the optional package. */
interface TensorLike {
  data: ArrayLike<number | bigint>;
  dims: readonly number[];
}
type Tokenize = (texts: string[], options: { padding: boolean; truncation: boolean; max_length: number }) => Record<string, TensorLike>;
type Forward = (inputs: Record<string, TensorLike>) => Promise<Record<string, TensorLike | undefined>>;

interface Loaded {
  env: Record<string, unknown>;
  tokenizer: (repo: string, options: object) => Promise<Tokenize>;
  model: (repo: string, options: object) => Promise<Forward>;
}

function isModuleNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ERR_MODULE_NOT_FOUND" || error.code === "MODULE_NOT_FOUND");
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null) throw new TypeError(`${PACKAGE} has no ${what}`);
  return value as Record<string, unknown>;
}

/** `X.from_pretrained` bound to its class (the library's static methods use `this`). */
function loaderOf<T>(module: Record<string, unknown>, name: string): (repo: string, options: object) => Promise<T> {
  const owner = module[name];
  if (typeof owner !== "function") throw new TypeError(`${PACKAGE} has no ${name}`);
  const load: unknown = (owner as unknown as Record<string, unknown>).from_pretrained;
  if (typeof load !== "function") throw new TypeError(`${PACKAGE} has no ${name}.from_pretrained`);
  return (repo, options) => (load as (repo: string, options: object) => Promise<T>).call(owner, repo, options);
}

async function importLibrary(): Promise<Loaded | "missing"> {
  let imported: unknown;
  try {
    imported = await import(PACKAGE);
  } catch (error) {
    if (isModuleNotFound(error)) return "missing";
    throw error;
  }
  const module = record(imported, "exports");
  // the library's own env object: its switches must be set on it, not on a copy
  return { env: record(module.env, "env"), tokenizer: loaderOf<Tokenize>(module, "AutoTokenizer"), model: loaderOf<Forward>(module, "AutoModel") };
}

function toNumbers(data: ArrayLike<number | bigint>): number[] {
  return Array.from(data, (x) => Number(x));
}

/** Token-level output → one pooled, normalized vector per text (`pool()` of embedder.ts). */
export function poolBatch(output: TensorLike, mask: TensorLike, spec: ModelSpec): Float32Array[] {
  const [batch, length, dims] = output.dims;
  if (batch === undefined || length === undefined || dims !== spec.dims || !(output.data instanceof Float32Array)) {
    throw new Error(`model output of shape [${output.dims.join(", ")}] does not fit ${String(spec.dims)} dimensions`);
  }
  const maskValues = toNumbers(mask.data);
  const vectors: Float32Array[] = [];
  for (let i = 0; i < batch; i++) {
    const tokens = output.data.subarray(i * length * dims, (i + 1) * length * dims);
    vectors.push(pool(tokens, dims, maskValues.slice(i * length, (i + 1) * length), spec.pooling));
  }
  return vectors;
}

class TransformersEmbedder implements Embedder {
  private readonly queue = new EmbedQueue();

  constructor(
    readonly model: ModelSpec,
    private readonly tokenize: Tokenize,
    private readonly forward: Forward,
  ) {}

  embed(texts: readonly string[], kind: EmbedKind, signal?: AbortSignal): Promise<Float32Array[]> {
    const prefix = kind === "query" ? this.model.queryPrefix : this.model.documentPrefix;
    return this.queue.run(
      kind,
      async () => {
        if (texts.length === 0) return [];
        const inputs = this.tokenize(texts.map((t) => prefix + t), { padding: true, truncation: true, max_length: this.model.maxTokens });
        const mask = inputs.attention_mask;
        if (mask === undefined) throw new Error("tokenizer returned no attention mask");
        const outputs = await this.forward(inputs);
        const tokens = outputs.last_hidden_state ?? outputs.token_embeddings;
        if (tokens === undefined) throw new Error("model returned no token-level output");
        return poolBatch(tokens, mask, this.model);
      },
      signal,
    );
  }
}

/** {@link EmbedderLoader} over the real library; never reaches the network. */
export const loadTransformersEmbedder: EmbedderLoader = async (spec: ModelSpec, modelDir: string): Promise<EmbedderLoad> => {
  let lib: Loaded | "missing";
  try {
    lib = await importLibrary();
  } catch (error) {
    return { ok: false, reason: "load-error", detail: error instanceof Error ? error.name : typeof error };
  }
  if (lib === "missing") return { ok: false, reason: "package-missing", detail: `${PACKAGE} is not installed` };
  const check = await verifyModelFiles(spec, modelDir);
  if (!check.ok) {
    const missing = check.files.filter((f) => f.state === "missing").map((f) => f.path);
    if (missing.length > 0) return { ok: false, reason: "model-missing", detail: `missing: ${missing.join(", ")}` };
    const wrong = check.files.filter((f) => f.state !== "ok").map((f) => f.path);
    return { ok: false, reason: "checksum-mismatch", detail: `mismatch: ${wrong.join(", ")}` };
  }
  Object.assign(lib.env, { allowRemoteModels: false, allowLocalModels: true, localModelPath: modelDir, useFSCache: false, useBrowserCache: false });
  try {
    const options = { local_files_only: true };
    const tokenize = await lib.tokenizer(spec.repo, options);
    const file = spec.modelFileName === undefined ? {} : { model_file_name: spec.modelFileName };
    const forward = await lib.model(spec.repo, { ...options, dtype: spec.dtype, ...file });
    return { ok: true, embedder: new TransformersEmbedder(spec, tokenize, forward) };
  } catch (error) {
    return { ok: false, reason: "load-error", detail: error instanceof Error ? `${error.name}: ${error.message}` : typeof error };
  }
};
