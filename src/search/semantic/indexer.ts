import type { Db } from "../../db/connection.js";
import type { Logger } from "../../log.js";
import type { Embedder, EmbedderHandle } from "./embedder.js";
import type { ModelSpec } from "./models.js";
import { textSha256 } from "./text.js";
import { errorFields } from "../stage.js";
import { missingPassageVectors, passageStats, writePassageVectors } from "./passage-store.js";
import { deleteRejectedVectors, indexStats, missingVectors, writeVectors, type IndexStats } from "./vector-store.js";

export const NOTIFY_DEBOUNCE_MS = 500;
export const INDEX_BATCH = 8;
/** Waits before the next pass after a pass with failed batches; the last one repeats until a pass is clean. */
export const RETRY_BACKOFF_MS: readonly number[] = [30_000, 120_000, 600_000];

export interface VectorIndexer {
  /** After a committed write (debounced {@link NOTIFY_DEBOUNCE_MS}). */
  notify(scope: string): void;
  /** Re-embeds every current version in place; search keeps serving the old rows until each is replaced. */
  rebuild(scope: string): { queued: number };
  status(scope: string): IndexStats & { passages: { total: number; embedded: number }; running: boolean; lastError: string | null };
  stop(): Promise<void>;
}

export interface IndexerDeps {
  handle: EmbedderHandle;
  /** Scopes where stage b may run (`local` allowed); others are never indexed. */
  scopes: readonly string[];
  exists: (scope: string) => boolean;
  open: (scope: string) => Db;
  /** Runs before each pass: brings derived indexes up to date, such as the passages of a file stored before D403. */
  prepare?: (db: Db) => void;
  now: () => Date;
  log: Logger;
  debounceMs?: number;
  /** {@link RETRY_BACKOFF_MS} by default. */
  backoffMs?: readonly number[];
}

interface ScopeState {
  timer: NodeJS.Timeout | undefined;
  running: Promise<void> | null;
  /** A run was asked for while one was running; `force` if any of the asks was a rebuild. */
  again: { force: boolean } | null;
  lastError: string | null;
  /** Passes in a row with a failed batch; picks the backoff. */
  failures: number;
  retry: NodeJS.Timeout | undefined;
}

export interface CatchUpDeps {
  /** Only for the log line of a failed batch. */
  scope: string;
  /** Re-embeds rows of the model as well (rebuild). */
  force: boolean;
  now: () => Date;
  log: Logger;
  /** Read after every embedding: a pass stops between batches and drops a batch embedded after the stop. */
  stopped: () => boolean;
}

async function embedBatch(db: Db, spec: ModelSpec, embedder: Embedder, batch: readonly { seq: number; version: number; text: string }[], deps: CatchUpDeps): Promise<void> {
  const vectors = await embedder.embed(batch.map((m) => m.text), "document");
  if (deps.stopped()) return;
  writeVectors(
    db,
    batch.map((m, j) => {
      const vector = vectors[j];
      if (vector === undefined) throw new Error(`embedder returned ${String(vectors.length)} vectors for ${String(batch.length)} texts`);
      return { seq: m.seq, version: m.version, model: spec.id, dims: spec.dims, textSha256: textSha256(m.text), vector };
    }),
    deps.now(),
  );
}

async function embedPassages(db: Db, spec: ModelSpec, embedder: Embedder, batch: readonly { seq: number; text: string; textSha256: string }[], deps: CatchUpDeps): Promise<void> {
  const vectors = await embedder.embed(batch.map((m) => m.text), "document");
  if (deps.stopped()) return;
  writePassageVectors(
    db,
    batch.map((m, j) => {
      const vector = vectors[j];
      if (vector === undefined) throw new Error(`embedder returned ${String(vectors.length)} vectors for ${String(batch.length)} texts`);
      return { seq: m.seq, model: spec.id, dims: spec.dims, textSha256: m.textSha256, vector };
    }),
    deps.now(),
  );
}

/**
 * One catch-up pass over an open scope file: deletes the vectors of rejected rules, then embeds the missing rule
 * and passage vectors in batches of {@link INDEX_BATCH}. A failed batch is logged and skipped; the count of failed
 * batches is the answer. The background indexer runs it per pass; the use watch runs it once on its copy.
 */
export async function catchUpVectors(db: Db, spec: ModelSpec, embedder: Embedder, deps: CatchUpDeps): Promise<number> {
  deleteRejectedVectors(db);
  const missing = missingVectors(db, spec, { force: deps.force });
  let failed = 0;
  for (let i = 0; i < missing.length && !deps.stopped(); i += INDEX_BATCH) {
    try {
      await embedBatch(db, spec, embedder, missing.slice(i, i + INDEX_BATCH), deps);
    } catch (error) {
      failed += 1;
      deps.log.warn("vector-index-error", { scope: deps.scope, ...errorFields(error) });
    }
  }
  // Passages after the rules (D403), on the same embedder queue; a stale row is dropped at write time.
  const passages = missingPassageVectors(db, spec, { force: deps.force });
  for (let i = 0; i < passages.length && !deps.stopped(); i += INDEX_BATCH) {
    try {
      await embedPassages(db, spec, embedder, passages.slice(i, i + INDEX_BATCH), deps);
    } catch (error) {
      failed += 1;
      deps.log.warn("vector-index-error", { scope: deps.scope, ...errorFields(error) });
    }
  }
  return failed;
}

/**
 * Background catch-up of the rule vectors (docs/search/stages-b-c.md §5.3): at start for every scope
 * (after crash, restore or model change, rows of another model count as missing), after writes, and
 * on rebuild. One run per scope at a time; batches of {@link INDEX_BATCH} documents go through the
 * embedder queue behind waiting queries. `writeVectors` discards rows that went stale in flight. A
 * failed batch is remembered and skipped, the rest of the pass goes on, and the scope gets another
 * pass after {@link RETRY_BACKOFF_MS}. Vectors of rejected rules are deleted at the start of a pass.
 */
export function startVectorIndexer(deps: IndexerDeps): VectorIndexer {
  const spec = deps.handle.model;
  const debounce = deps.debounceMs ?? NOTIFY_DEBOUNCE_MS;
  const backoff = deps.backoffMs ?? RETRY_BACKOFF_MS;
  const states = new Map<string, ScopeState>(
    deps.scopes.map((s) => [s, { timer: undefined, running: null, again: null, lastError: null, failures: 0, retry: undefined }]),
  );
  let stopped = false;
  // read through a call: the flag changes while a pass awaits the embedder
  const isStopped = (): boolean => stopped;
  let onStop: () => void = () => undefined;
  // a pass waiting for the model gives up on stop instead of holding stop() until the model loaded
  const stopping = new Promise<null>((resolve) => {
    onStop = () => {
      resolve(null);
    };
  });

  /** Failed batches of the pass; 0 when it ran clean or did not run. */
  async function pass(scope: string, force: boolean): Promise<number> {
    const loaded = await Promise.race([deps.handle.ready, stopping]);
    if (loaded?.state !== "ready" || isStopped() || !deps.exists(scope)) return 0;
    const db = deps.open(scope);
    deps.prepare?.(db);
    return catchUpVectors(db, spec, loaded.embedder, { scope, force, now: deps.now, log: deps.log, stopped: isStopped });
  }

  /** A failed rebuild retries as a rebuild: rows it did not replace still look fresh to a plain pass. */
  function retryLater(scope: string, state: ScopeState, force: boolean): void {
    const wait = backoff[Math.min(state.failures, backoff.length) - 1] ?? 0;
    clearTimeout(state.retry);
    state.retry = setTimeout(() => {
      state.retry = undefined;
      schedule(scope, force);
    }, wait);
  }

  function schedule(scope: string, force: boolean): void {
    const state = states.get(scope);
    if (state === undefined || stopped) return;
    if (state.running !== null) {
      state.again = { force: force || (state.again?.force ?? false) };
      return;
    }
    state.running = pass(scope, force)
      .then(
        (failed) => {
          if (failed === 0) {
            state.lastError = null;
            state.failures = 0;
            return;
          }
          state.lastError = `embedding error in ${String(failed)} batch(es), retrying`;
          state.failures += 1;
          if (!stopped) retryLater(scope, state, force);
        },
        (error: unknown) => {
          state.lastError = "embedding error";
          state.failures += 1;
          deps.log.warn("vector-index-error", { scope, ...errorFields(error) });
          if (!stopped) retryLater(scope, state, force);
        },
      )
      .finally(() => {
        state.running = null;
        const again = state.again;
        state.again = null;
        if (again !== null) schedule(scope, again.force);
      });
  }

  for (const scope of deps.scopes) schedule(scope, false);

  return {
    notify(scope) {
      const state = states.get(scope);
      if (state === undefined || stopped) return;
      clearTimeout(state.timer);
      state.timer = setTimeout(() => {
        state.timer = undefined;
        schedule(scope, false);
      }, debounce);
    },
    rebuild(scope) {
      if (!states.has(scope) || !deps.exists(scope)) return { queued: 0 };
      const db = deps.open(scope);
      const queued = missingVectors(db, spec, { force: true }).length + missingPassageVectors(db, spec, { force: true }).length;
      schedule(scope, true);
      return { queued };
    },
    status(scope) {
      const state = states.get(scope);
      const db = deps.open(scope);
      return { ...indexStats(db, spec), passages: passageStats(db, spec), running: (state?.running ?? null) !== null, lastError: state?.lastError ?? null };
    },
    async stop() {
      stopped = true;
      onStop();
      for (const state of states.values()) {
        clearTimeout(state.timer);
        clearTimeout(state.retry);
      }
      await Promise.all([...states.values()].flatMap((s) => (s.running === null ? [] : [s.running])));
    },
  };
}
