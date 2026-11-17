import { EmbedderHandle, EmbedQueue, normalize, type Embedder, type EmbedderLoad, type EmbedKind } from "../../../src/search/semantic/embedder.js";
import { MODELS, type ModelSpec } from "../../../src/search/semantic/models.js";

/** granite-embedding-311m-multilingual-r2 with 16 dimensions: the fake's vectors fit it; ids and prefixes stay those of the table. */
export const FAKE_SPEC: ModelSpec = { ...MODELS["granite-embedding-311m-multilingual-r2"], dims: 16 };

function bucket(word: string, dims: number): number {
  let h = 2166136261;
  for (const ch of word) h = Math.imul(h ^ (ch.codePointAt(0) ?? 0), 16777619);
  return (h >>> 0) % dims;
}

export interface FakeOptions {
  /** Words embedded as another word (a "meaning" the lexical stage does not know). */
  aliases?: Readonly<Record<string, string>>;
  /** Real-time delay per call in ms. */
  delayMs?: number;
  /** Rejects every call with this error. */
  fail?: Error;
}

/** Deterministic vectors from a word hash; no model, no network (docs/search/stages-b-c.md §12). */
export class FakeEmbedder implements Embedder {
  readonly calls: { texts: string[]; kind: EmbedKind }[] = [];
  private readonly queue = new EmbedQueue();

  constructor(
    readonly model: ModelSpec = FAKE_SPEC,
    private readonly options: FakeOptions = {},
  ) {}

  vector(text: string): Float32Array {
    const v = new Float32Array(this.model.dims);
    v[0] = 0.01;
    for (const raw of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
      const word = this.options.aliases?.[raw] ?? raw;
      const i = bucket(word, this.model.dims);
      v[i] = (v[i] ?? 0) + 1;
    }
    return normalize(v);
  }

  embed(texts: readonly string[], kind: EmbedKind, signal?: AbortSignal): Promise<Float32Array[]> {
    return this.queue.run(
      kind,
      async () => {
        this.calls.push({ texts: [...texts], kind });
        if (this.options.delayMs !== undefined) await new Promise((r) => setTimeout(r, this.options.delayMs));
        if (this.options.fail !== undefined) throw this.options.fail;
        return texts.map((t) => this.vector(t));
      },
      signal,
    );
  }
}

/** A handle that is ready (or failed) once its promise settled; `await handle.ready` first. */
export function fakeHandle(load: EmbedderLoad | Embedder, spec: ModelSpec = FAKE_SPEC): EmbedderHandle {
  const result: EmbedderLoad = "ok" in load ? load : { ok: true, embedder: load };
  return new EmbedderHandle(spec, () => Promise.resolve(result));
}

/** A handle that stays loading. */
export function loadingHandle(spec: ModelSpec = FAKE_SPEC): EmbedderHandle {
  return new EmbedderHandle(spec, () => new Promise<EmbedderLoad>(() => undefined));
}
