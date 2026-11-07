import type { ModelSpec, Pooling } from "./models.js";

export type EmbedKind = "query" | "document";

export interface Embedder {
  readonly model: ModelSpec;
  /** L2-normalized, length `model.dims` each. Queries jump the queue ahead of indexing batches. */
  embed(texts: readonly string[], kind: EmbedKind, signal?: AbortSignal): Promise<Float32Array[]>;
}

/** Why the model directory outside the data directory is unsafe to load from (stages-b-c.md §8). */
export type ModelDirReason = "model-dir-symlink" | "model-dir-owner" | "model-dir-writable" | "model-dir-parent" | "model-dir-unreadable";

export type EmbedderLoad =
  | { ok: true; embedder: Embedder }
  | { ok: false; reason: "package-missing" | "model-missing" | "checksum-mismatch" | ModelDirReason | "load-error"; detail: string };

export type EmbedderLoader = (spec: ModelSpec, modelDir: string) => Promise<EmbedderLoad>;

/** Scales `vector` to unit length in place; a zero vector cannot be compared and is refused. */
export function normalize(vector: Float32Array): Float32Array {
  let sum = 0;
  for (const x of vector) sum += x * x;
  const norm = Math.sqrt(sum);
  if (!Number.isFinite(norm) || norm === 0) throw new Error("cannot normalize a zero or non-finite vector");
  for (let i = 0; i < vector.length; i++) vector[i] = (vector[i] ?? 0) / norm;
  return vector;
}

/**
 * Sentence vector from token-level output (`tokens`: sequence length × `dims`, row-major) and its
 * attention mask. Done here instead of by pipeline options, so the result does not depend on the
 * pooling modes a library version knows. CLS is position 0; last token is the last position with
 * mask 1, which holds for left and right padding.
 */
export function pool(tokens: Float32Array, dims: number, mask: readonly number[], how: Pooling): Float32Array {
  if (dims <= 0 || tokens.length !== mask.length * dims) {
    throw new Error(`token output of ${String(tokens.length)} values does not fit ${String(mask.length)} positions × ${String(dims)}`);
  }
  const position = how === "cls" ? 0 : mask.lastIndexOf(1);
  if (position < 0 || mask[position] !== 1) throw new Error("no attended position to pool");
  return normalize(tokens.slice(position * dims, (position + 1) * dims));
}

/** More than {@link MAX_WAITING_QUERIES} queries waiting for the model. */
export class EmbedderBusyError extends Error {
  constructor() {
    super("embedder busy");
    this.name = "EmbedderBusyError";
  }
}

export const MAX_WAITING_QUERIES = 4;

interface Job {
  task: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  signal: AbortSignal | undefined;
  onAbort: () => void;
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException("aborted", "AbortError");
}

/**
 * One inference at a time (docs/search/stages-b-c.md §5.2): waiting queries go before indexing
 * batches, at most {@link MAX_WAITING_QUERIES} queries wait. A running inference cannot be
 * cancelled; an abort only removes a job that has not started.
 */
export class EmbedQueue {
  private running = false;
  private readonly queries: Job[] = [];
  private readonly documents: Job[] = [];

  run<T>(kind: EmbedKind, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted === true) return Promise.reject(abortError(signal));
    const waiting = kind === "query" ? this.queries : this.documents;
    if (kind === "query" && this.running && waiting.length >= MAX_WAITING_QUERIES) return Promise.reject(new EmbedderBusyError());
    return new Promise<T>((resolve, reject) => {
      const job: Job = {
        task,
        resolve: resolve as (value: unknown) => void,
        reject,
        signal,
        onAbort: () => {
          const at = waiting.indexOf(job);
          if (at < 0) return;
          waiting.splice(at, 1);
          if (signal !== undefined) reject(abortError(signal));
        },
      };
      signal?.addEventListener("abort", job.onAbort, { once: true });
      waiting.push(job);
      this.next();
    });
  }

  private next(): void {
    if (this.running) return;
    const job = this.queries.shift() ?? this.documents.shift();
    if (job === undefined) return;
    job.signal?.removeEventListener("abort", job.onAbort);
    this.running = true;
    job
      .task()
      .then(job.resolve, job.reject)
      .finally(() => {
        this.running = false;
        this.next();
      });
  }
}

export type EmbedderState =
  | { state: "loading" }
  | { state: "ready"; embedder: Embedder }
  | { state: "failed"; reason: Exclude<EmbedderLoad, { ok: true }>["reason"]; detail: string };

/** The embedder of the running service: loads once in the background, read by stage b and the indexer. */
export class EmbedderHandle {
  #state: EmbedderState = { state: "loading" };
  readonly ready: Promise<EmbedderState>;

  constructor(
    readonly model: ModelSpec,
    load: () => Promise<EmbedderLoad>,
  ) {
    this.ready = load().then(
      (result): EmbedderState => (result.ok ? { state: "ready", embedder: result.embedder } : { state: "failed", reason: result.reason, detail: result.detail }),
      (error: unknown): EmbedderState => ({ state: "failed", reason: "load-error", detail: error instanceof Error ? error.name : typeof error }),
    );
    void this.ready.then((state) => {
      this.#state = state;
    });
  }

  get state(): EmbedderState {
    return this.#state;
  }
}
