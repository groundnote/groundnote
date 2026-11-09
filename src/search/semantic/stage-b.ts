import { endianness } from "node:os";
import type { Db } from "../../db/connection.js";
import type { Logger } from "../../log.js";
import type { StageState } from "../schemas.js";
import type { Candidate, PassageOutcome, SearchStage, StageOutcome, StageQuery, StageReadiness, StageRequest } from "../stage.js";
import { EmbedderBusyError, type EmbedderHandle, type EmbedderState } from "./embedder.js";
import { nearestPassages, passageStats } from "./passage-store.js";
import { nearest, searchable } from "./vector-store.js";

/** Code constant (docs/search/stages-b-c.md §14.5): how long a search waits for the query vector. */
export const SEMANTIC_DEADLINE_MS = 1000;
/** Neighbours per scope (§5.4). */
export const SEMANTIC_POOL = 50;
/**
 * Smallest cosine of a stage-b neighbour; nearer ones do not enter the pool or the RRF. Measured in
 * eval/semantic: at 0.45 the real set keeps 90 % and the synthetic set 96 % of the best relevant
 * hits, while the long tail of unrelated neighbours stays out.
 */
export const SEMANTIC_MIN_COSINE = 0.45;

export interface SemanticStageDeps {
  /** Null when `search.semantic.enabled` is false. */
  handle: EmbedderHandle | null;
  /** `local` in the scope's `providers_allowed`. */
  allowed: (scope: string) => boolean;
  monotonic: () => number;
  log: Logger;
  /** Byte order of the host, `os.endianness()` by default; the vector matrix reads float32 little-endian. */
  endianness?: "LE" | "BE";
}

function failed(reason: string): StageState {
  return { state: "failed", duration_ms: null, reason };
}

/** Reasons of section 9 for an embedder that cannot serve; never query or rule text. */
function unavailable(state: Exclude<EmbedderState, { state: "ready" }>, id: string): string {
  if (state.state === "loading") return `model ${id} is loading`;
  switch (state.reason) {
    case "package-missing":
      return "package @huggingface/transformers not installed";
    case "model-missing":
      return `model ${id} not downloaded (groundnote model fetch)`;
    case "checksum-mismatch":
      return `model ${id} files do not match their checksums`;
    case "model-dir-symlink":
      return "model directory contains a symlink";
    case "model-dir-owner":
      return "model directory is not owned by this user";
    case "model-dir-writable":
      return "model directory is group- or world-writable";
    case "model-dir-parent":
      return "a parent of the model directory is not owned by root or this user, or writable by others";
    case "model-dir-unreadable":
      return "model directory cannot be checked";
    case "load-error":
      return "embedding error";
  }
}

const DEADLINE = Symbol("deadline");

const BIG_ENDIAN = "vector store needs a little-endian host";

/**
 * Resolves with the value, or with {@link DEADLINE} when `deadline` (monotonic ms) passes first. A
 * deadline that passed while stage a held the event loop still gives the promise one turn of the
 * loop: a vector the embedder finished meanwhile is delivered there and used.
 */
function within<T>(promise: Promise<T>, deadline: number, monotonic: () => number): Promise<T | typeof DEADLINE> {
  const left = deadline - monotonic();
  let timer: NodeJS.Timeout | undefined;
  let immediate: NodeJS.Immediate | undefined;
  const expired = new Promise<typeof DEADLINE>((resolve) => {
    if (left <= 0) {
      immediate = setImmediate(() => {
        resolve(DEADLINE);
      });
      return;
    }
    timer = setTimeout(() => {
      resolve(DEADLINE);
    }, left);
  });
  return Promise.race([promise, expired]).finally(() => {
    clearTimeout(timer);
    clearImmediate(immediate);
  });
}

function percent(part: number, whole: number): number {
  return Math.round((part / whole) * 100);
}

/** Stage b (§5): the query vector against the stored rule vectors of each scope, top {@link SEMANTIC_POOL} by cosine. */
export class SemanticStage implements SearchStage {
  readonly name = "b";

  private readonly littleEndian: boolean;

  constructor(private readonly deps: SemanticStageDeps) {
    this.littleEndian = (deps.endianness ?? endianness()) === "LE";
  }

  readiness(scopes: readonly string[]): StageReadiness {
    const { handle } = this.deps;
    if (handle === null || !scopes.some((scope) => this.deps.allowed(scope))) return "off";
    if (!this.littleEndian) return "failed";
    const { state } = handle.state;
    return state === "ready" ? "on" : state;
  }

  availability(scope: string): StageState | null {
    const { handle } = this.deps;
    if (handle === null) return { state: "off", duration_ms: null, reason: "disabled in config" };
    if (!this.deps.allowed(scope)) return { state: "not-allowed", duration_ms: null, reason: "provider local not allowed for this scope" };
    if (!this.littleEndian) return failed(BIG_ENDIAN);
    const state = handle.state;
    return state.state === "ready" ? null : failed(unavailable(state, handle.model.id));
  }

  start(input: { query: StageQuery; deadline: number; signal: AbortSignal }): StageRequest {
    const { handle, monotonic, log } = this.deps;
    const state = handle?.state ?? { state: "loading" as const };
    if (handle === null || state.state !== "ready" || !this.littleEndian) {
      const reason =
        handle === null
          ? "disabled in config"
          : state.state !== "ready"
            ? unavailable(state, handle.model.id)
            : BIG_ENDIAN;
      return { run: () => Promise.resolve({ state: "failed", reason }), passages: () => Promise.resolve({ state: "failed", reason }) };
    }
    const spec = handle.model;
    const text = input.query.text ?? input.query.terms.join(" ");
    const vector = state.embedder.embed([text], "query", input.signal).then((vectors) => {
      const first = vectors[0];
      if (first?.length !== spec.dims) throw new Error(`embedder returned no vector of ${String(spec.dims)} values`);
      return first;
    });
    // The outcome is read per scope; a rejection nobody reads (every scope failed early) is not an error.
    vector.catch(() => undefined);
    let logged = false;
    /** The query vector within the deadline, or the outcome of a stage that could not get it. */
    const queryVector = async (): Promise<Float32Array | { state: "failed"; reason: string }> => {
      let query: Float32Array | typeof DEADLINE;
      try {
        query = await within(vector, input.deadline, monotonic);
      } catch (error) {
        if (error instanceof EmbedderBusyError) return { state: "failed", reason: "embedder busy" };
        if (!logged) log.warn("semantic-embedding-error", { name: error instanceof Error ? error.name : typeof error });
        logged = true;
        return { state: "failed", reason: "embedding error" };
      }
      if (query === DEADLINE) return { state: "failed", reason: `deadline of ${String(SEMANTIC_DEADLINE_MS)} ms exceeded` };
      return query;
    };
    const run = async ({ scope, db }: { scope: string; db: Db }): Promise<StageOutcome> => {
      const stats = searchable(db, spec);
      if (stats.total > 0 && stats.embedded === 0) {
        return { state: "failed", reason: `index empty: 0 of ${String(stats.total)} rules embedded, indexing in background` };
      }
      const query = await queryVector();
      if (!(query instanceof Float32Array)) return query;
      // filtering the sorted top k keeps a prefix: the same as filtering before taking k
      const neighbours = nearest(db, spec, query, SEMANTIC_POOL, input.query.includeProposals).filter((n) => n.cosine >= SEMANTIC_MIN_COSINE);
      const candidates: Candidate[] = neighbours.map((n) => ({
        scope,
        ruleId: n.ruleId,
        seq: n.seq,
        version: n.version,
        score: n.cosine,
      }));
      const missing = stats.total - stats.embedded;
      const reason = missing > 0 ? `index incomplete: ${String(missing)} of ${String(stats.total)} rules (${String(percent(missing, stats.total))} %) not embedded yet` : null;
      return { state: "ran", reason, candidates };
    };
    /** The same pool size and cosine floor as for rules until passages are measured on their own (D404). */
    const passages = async ({ scope, db }: { scope: string; db: Db }): Promise<PassageOutcome> => {
      const stats = passageStats(db, spec);
      if (stats.total === 0) return { state: "ran", reason: null, passages: [] };
      if (stats.embedded === 0) return { state: "failed", reason: `index empty: 0 of ${String(stats.total)} passages embedded, indexing in background` };
      const query = await queryVector();
      if (!(query instanceof Float32Array)) return query;
      const found = nearestPassages(db, spec, query, SEMANTIC_POOL)
        .filter((n) => n.cosine >= SEMANTIC_MIN_COSINE)
        .map((n) => ({ scope, sourceId: n.sourceId, version: n.version, passageNo: n.passageNo, seq: n.seq, score: n.cosine }));
      const missing = stats.total - stats.embedded;
      const reason = missing > 0 ? `index incomplete: ${String(missing)} of ${String(stats.total)} passages not embedded yet` : null;
      return { state: "ran", reason, passages: found };
    };
    return { run, passages };
  }
}
