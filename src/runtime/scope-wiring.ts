import { performance } from "node:perf_hooks";
import type { Config } from "../config/file.js";
import { modelDirPermissionProblem } from "../config/startup.js";
import type { Db } from "../db/connection.js";
import type { OpsStore } from "../db/ops-store.js";
import { passageIndex } from "../db/passages.js";
import type { ScopeStoreOptions } from "../db/scope-store.js";
import { searchSettings } from "../domain/rules.js";
import { rehashOnOpen } from "../extraction/ops.js";
import type { Logger } from "../log.js";
import { extractionSettingsOf } from "../memory/runtime.js";
import type { VectorIndexOps } from "../ops/app.js";
import { EmbedderHandle } from "../search/semantic/embedder.js";
import { startVectorIndexer, type VectorIndexer } from "../search/semantic/indexer.js";
import { modelSpec } from "../search/semantic/models.js";
import { SemanticStage } from "../search/semantic/stage-b.js";
import { loadTransformersEmbedder } from "../search/semantic/transformers-embedder.js";

/**
 * How a scope file is opened and served with stage b, shared by `groundnote serve` and the local use watch
 * (eval/nutzen/SCHNITT.md §3): the same migrations and rehash on open, the same passage index before a
 * catch-up, the same embedder with the same model directory check.
 */

export interface ScopeStoreBase {
  dataDir: string;
  ops: OpsStore;
  now: () => Date;
  log: Logger;
  onWrite?: (scope: string) => void;
  afterOpen?: (scope: string, db: Db) => void;
}

/** The scope store options of a configured instance: its scopes, and the rehash of D411 after the migrations. */
export function scopeStoreOptions(config: Config, base: ScopeStoreBase): ScopeStoreOptions {
  return { ...base, scopes: config.scopes.map((s) => s.name), afterMigrate: rehashOnOpen(extractionSettingsOf(config), base.log) };
}

/** Scopes where stage b may run: those that allow `local`. */
export function localScopes(config: Config): string[] {
  return config.scopes.filter((s) => s.providers_allowed.includes("local")).map((s) => s.name);
}

/** What runs before a vector catch-up of a scope file: the passages of a file stored before D403. */
export function vectorPrepare(config: Config): (db: Db) => void {
  const lexical = searchSettings(config).lexical;
  return (db) => {
    passageIndex(db, lexical);
  };
}

/** The embedder of `search.semantic`, loading in the background; null when stage b is off. */
export function embedderHandle(config: Config, dataDir: string, log: Logger): EmbedderHandle | null {
  const semantic = config.search.semantic;
  if (!semantic.enabled) return null;
  const spec = modelSpec(semantic.model);
  const modelDir = modelDirPermissionProblem(config, dataDir);
  const handle = new EmbedderHandle(spec, () =>
    modelDir.problem === null
      ? loadTransformersEmbedder(spec, modelDir.dir)
      : Promise.resolve({ ok: false, reason: modelDir.problem.reason, detail: modelDir.problem.detail }),
  );
  void handle.ready.then((state) => {
    if (state.state === "failed") log.warn("semantic-unavailable", { model: spec.id, reason: state.reason, detail: state.detail });
    else log.info("semantic-ready", { model: spec.id });
  });
  return handle;
}

/** Stage b over a handle, allowed on the scopes of {@link localScopes}. */
export function semanticStageOf(config: Config, handle: EmbedderHandle | null, log: Logger): SemanticStage {
  const local = localScopes(config);
  return new SemanticStage({ handle, allowed: (scope) => local.includes(scope), monotonic: () => performance.now(), log });
}

export interface Semantic {
  b: SemanticStage;
  vectorIndex: VectorIndexOps | null;
  indexer: VectorIndexer | null;
}

export interface SemanticScopes {
  exists(scope: string): boolean;
  open(scope: string): Db;
}

/**
 * Stage b (docs/search/stages-b-c.md §5, §8): the embedder loads in the background, the indexer
 * catches up every scope that allows `local`. A missing package or model is a warning, not a refusal.
 */
export function semanticStage(config: Config, dataDir: string, scopes: SemanticScopes, log: Logger, now: () => Date): Semantic {
  const handle = embedderHandle(config, dataDir, log);
  const b = semanticStageOf(config, handle, log);
  if (handle === null) return { b, vectorIndex: null, indexer: null };
  const local = localScopes(config);
  const indexer = startVectorIndexer({
    handle,
    scopes: local,
    exists: (s) => scopes.exists(s),
    open: (s) => scopes.open(s),
    prepare: vectorPrepare(config),
    now,
    log,
  });
  return { b, vectorIndex: { model: handle.model.id, scopes: local, available: () => handle.state.state === "ready", indexer }, indexer };
}
