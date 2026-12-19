import { createHash } from "node:crypto";
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseConfig, type Config } from "../../src/config/file.js";
import { schemaVersion } from "../../src/db/migrate.js";
import { openConnection, type Db } from "../../src/db/connection.js";
import { OpsStore } from "../../src/db/ops-store.js";
import { ScopeStore } from "../../src/db/scope-store.js";
import type { Logger } from "../../src/log.js";
import { JEV_MODELS, type JevModel } from "../../src/search/rerank/jev-client.js";
import { checkPrivateDir, useDirOf } from "../../src/quality/nutzen/cases.js";
import { embedderHandle, scopeStoreOptions, semanticStageOf, vectorPrepare } from "../../src/runtime/scope-wiring.js";
import type { EmbedderHandle } from "../../src/search/semantic/embedder.js";
import { catchUpVectors } from "../../src/search/semantic/indexer.js";
import type { ModelId } from "../../src/search/semantic/models.js";
import type { SemanticStage } from "../../src/search/semantic/stage-b.js";
import { missingVectors } from "../../src/search/semantic/vector-store.js";
import { searchSettings } from "../../src/domain/rules.js";
import { countsOf, dataAtOf, withhold, type Bestand, type Counts, type Withheld } from "./bestand.js";
import { FROZEN_FILE, writeFrozenMeta, type FrozenMeta } from "./history.js";

/**
 * Stage 1's instance (eval/nutzen/SCHNITT.md §3.1): a frozen copy of a real scope file, and per run a byte copy of it
 * opened through the instance's own wiring in a run directory below the nutzen directory.
 */

export type RunErrorCode =
  | "usage"
  | "model-refused"
  | "wal-pending"
  | "copy-invalid"
  | "scope-mismatch"
  | "frozen-missing"
  | "model-missing"
  | "vectors-incomplete"
  | "stage-b-missing"
  | "key-missing"
  | "cost-cap"
  | "jev-model-mismatch"
  | "bestand-refused"
  | "stage-c-missing"
  | "release-missing";

/** An expected refusal: a code, and a message that names a file or a scope, never a value of it. */
export class UseRunError extends Error {
  constructor(
    readonly code: RunErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "UseRunError";
  }
}

export const RUN_PREFIX = ".run-";
/** A run directory older than this is a leftover of a run that died before its `finally`. */
export const STALE_RUN_MS = 12 * 3_600_000;

function sha256Of(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Size and change time: a source that moves while it is copied gives no consistent copy. */
const fingerprint = (path: string): string => {
  const stat = statSync(path);
  return `${String(stat.size)}:${String(stat.mtimeMs)}:${String(stat.ctimeMs)}`;
};

/**
 * `freeze`: copies a scope file into `<scope>/frozen.sqlite`. SQLite never opens the source: better-sqlite3 is built
 * without URI filenames, so `immutable=1` is not available, and a read-only open of a WAL file would write its `-shm`
 * next to the source. With no WAL content and no rollback journal the main file alone holds every committed row, so
 * its bytes are copied, the copy is checked (quick_check, `meta.scope`) and renamed into place.
 */
export function freeze(evalDir: string, scope: string, from: string, now: Date): FrozenMeta {
  const source = isAbsolute(from) ? from : resolve(from);
  if (lstatSync(source, { throwIfNoEntry: false })?.isFile() !== true) throw new UseRunError("usage", "--from names no regular file");
  const wal = lstatSync(`${source}-wal`, { throwIfNoEntry: false });
  if (wal !== undefined && wal.size > 0) throw new UseRunError("wal-pending", "the source has a WAL with content; checkpoint it first");
  if (existsSync(`${source}-journal`)) throw new UseRunError("wal-pending", "the source has a rollback journal; open it once to roll it back");
  const scopeDir = join(useDirOf(evalDir), scope);
  checkPrivateDir(evalDir, "the eval directory");
  checkPrivateDir(useDirOf(evalDir), "nutzen/");
  checkPrivateDir(scopeDir, `nutzen/${scope}/`);
  const target = join(scopeDir, FROZEN_FILE);
  const tmp = `${target}.tmp`;
  const before = fingerprint(source);
  rmSync(tmp, { force: true });
  copyFileSync(source, tmp, constants.COPYFILE_EXCL);
  chmodSync(tmp, 0o600);
  try {
    if (fingerprint(source) !== before) throw new UseRunError("wal-pending", "the source changed while it was copied");
    const { version, dataAt } = checkedCopy(tmp, scope);
    renameSync(tmp, target);
    const meta: FrozenMeta = { sha256: sha256Of(target), bytes: statSync(target).size, schema_version: version, frozen_at: now.toISOString(), data_at: dataAt };
    writeFrozenMeta(scopeDir, meta);
    return meta;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** The schema version and data state of a copy that passes quick_check and belongs to `scope`. */
function checkedCopy(path: string, scope: string): { version: number; dataAt: string | null } {
  const db = openConnection(path, { mustExist: true });
  try {
    if (db.pragma("quick_check", { simple: true }) !== "ok") throw new UseRunError("copy-invalid", "the copy fails quick_check");
    const meta = db.prepare("SELECT scope FROM meta WHERE singleton = 1").get() as { scope: string } | undefined;
    if (meta?.scope !== scope) throw new UseRunError("scope-mismatch", `the source is not a file of scope ${scope}`);
    return { version: schemaVersion(db), dataAt: dataAtOf(db) };
  } finally {
    db.close();
  }
}

/** Removes run directories older than {@link STALE_RUN_MS}; a run directory holds a copy of real data. */
export function removeStaleRuns(useDir: string, now: Date): number {
  let removed = 0;
  for (const entry of readdirSync(useDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(RUN_PREFIX)) continue;
    const path = join(useDir, entry.name);
    if (now.getTime() - lstatSync(path).mtimeMs <= STALE_RUN_MS) continue;
    rmSync(path, { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

/**
 * {@link Counts} of a scope's frozen file, read from a byte copy in a run directory: SQLite never opens `frozen.sqlite`
 * itself (a WAL file would get its `-shm` beside it), and the copy is gone when this returns.
 */
export function frozenCounts(useDir: string, scope: string, seitUtc: number): Counts {
  const dir = makeRunDir(useDir);
  try {
    const copy = join(dir, `${scope}.sqlite`);
    copyInto(join(useDir, scope, FROZEN_FILE), copy);
    const db = openConnection(copy, { mustExist: true });
    try {
      return countsOf(db, seitUtc);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function makeRunDir(useDir: string): string {
  const dir = mkdtempSync(join(useDir, RUN_PREFIX));
  chmodSync(dir, 0o700);
  return dir;
}

/**
 * Models a comparison run may take (decision of the coordinator, 2026-11-17: no model of Chinese origin). `bge-m3`
 * (BAAI) and Qwen are refused with `model-refused`; a model the table of `src/search/semantic/models.ts` does not
 * know cannot run at all.
 */
export const ALLOWED_MODELS: readonly ModelId[] = ["granite-embedding-311m-multilingual-r2", "granite-embedding-97m-multilingual-r2"];

/** The JEV model of `--stages abc` without `--jev-model`: the one the server runs (`search.reranker.model`). */
export const DEFAULT_USE_JEV_MODEL: JevModel = "jev-1.14.0";

/**
 * What a run measures: stage a only, as production runs, stages a and b with an allowed model, or, for the explicit
 * comparison of JEV models on real cases (V-29), stages a, b and c with a JEV model.
 */
export type UseStages =
  | { stages: "a"; model: null; jevModel: null }
  | { stages: "ab"; model: ModelId; jevModel: null }
  | { stages: "abc"; model: ModelId; jevModel: JevModel; capUsd: number };

/** Refusals never repeat the value given: whatever was pasted there stays out of the output. */
export function stagesOf(stages: string | undefined, model: string | undefined, jevModel?: string, maxUsd?: string): UseStages {
  if (jevModel !== undefined && stages !== "abc") throw new UseRunError("usage", "--jev-model needs --stages abc");
  if (maxUsd !== undefined && stages !== "abc") throw new UseRunError("usage", "--max-usd needs --stages abc");
  if (stages === undefined || stages === "a") {
    if (model !== undefined) throw new UseRunError("usage", "--model needs --stages ab or abc");
    return { stages: "a", model: null, jevModel: null };
  }
  if (stages !== "ab" && stages !== "abc") throw new UseRunError("usage", "--stages is a, ab or abc");
  if (model === undefined) throw new UseRunError("usage", `--stages ${stages} needs --model`);
  const allowed = ALLOWED_MODELS.find((id) => id === model);
  if (allowed === undefined) throw new UseRunError("model-refused", `--model must be one of ${ALLOWED_MODELS.join(", ")}`);
  if (stages === "ab") return { stages: "ab", model: allowed, jevModel: null };
  const jev = jevModel ?? DEFAULT_USE_JEV_MODEL;
  if (!Object.hasOwn(JEV_MODELS, jev)) throw new UseRunError("usage", `--jev-model must be one of ${Object.keys(JEV_MODELS).join(", ")}`);
  const capUsd = Number(maxUsd ?? String(DEFAULT_USE_JEV_CAP_USD));
  if (!(capUsd > 0 && capUsd <= MAX_USE_JEV_CAP_USD)) throw new UseRunError("usage", `--max-usd must be above 0 and at most ${String(MAX_USE_JEV_CAP_USD)}`);
  return { stages: "abc", model: allowed, jevModel: jev as JevModel, capUsd };
}

/**
 * The hard cost limit of one `run --stages abc` over all its scopes, in USD (`--max-usd`, default and ceiling). The guard
 * of `jev.ts` counts every call with its body ceiling before it is sent, so the provider can never bill more; the
 * config's monthly cap gets the same value.
 */
export const DEFAULT_USE_JEV_CAP_USD = 0.25;
export const MAX_USE_JEV_CAP_USD = 0.5;

/**
 * The config of §3.1. Stage a only by default, as the server instance runs (`search.semantic.enabled: false`); with
 * `ab` the model comes from the eval model directory, local only, no reranker. With `abc` stage c as a scope with
 * `reranker: true` runs it on the server: `typesafe` allowed, every reranker value the server's default (threshold,
 * timeout, model), only the monthly cap set to the run's cap (`--max-usd`).
 */
export function useConfig(scope: string, modelDir: string, what: UseStages): Config {
  const reranked = what.stages === "abc";
  return parseConfig({
    instance: "nutzen",
    zone: "Europe/Berlin",
    public_url: "https://groundnote.example.org",
    scopes: [{ name: scope, providers_allowed: reranked ? ["local", "typesafe"] : ["local"], reranker: reranked }],
    access: { team_domain: "https://example.cloudflareaccess.com", aud_mcp: "aud-mcp", aud_approval: "aud-approval", aud_api: "aud-api" },
    search: {
      semantic: what.stages === "a" ? { enabled: false } : { enabled: true, model: what.model, model_dir: modelDir },
      reranker: what.stages === "abc" ? { enabled: true, monthly_cap_usd: what.capUsd } : { enabled: false },
    },
    backup: { kind: "litestream", target: "s3://bucket/groundnote", prefix: "nutzen", deadman_url: "https://hc.example.org/ping/abc", retention_days: 30 },
    at_rest: { kind: "volume" },
  });
}

export type HandleFactory = (config: Config, dataDir: string, log: Logger) => EmbedderHandle | null;

export interface OpenedCopy {
  db: Db;
  config: Config;
  /** Null with stages `a`. */
  b: SemanticStage | null;
  /** The model id of stage b; null with stages `a`. */
  model: string | null;
  /** The ops store of the run directory: stage c books its usage there. */
  ops: OpsStore;
  vectorsMissing: () => number;
  /** What the bestand list withheld in this copy; null without one (stages `a` and `ab`). */
  withheld: Withheld | null;
  close(): void;
}

/**
 * Opens `<runDir>/scopes/<scope>.sqlite`, a byte copy of the frozen file, as the instance opens a scope file
 * (migrations of the current code, rehash). With a bestand list (`--stages abc`) it tombstones what the list blocks
 * before anything reads the copy, the vectors included. With stage b on it waits for the model and catches the vectors up.
 */
export async function openCopy(
  runDir: string,
  frozen: string,
  scope: string,
  config: Config,
  log: Logger,
  handleOf: HandleFactory = embedderHandle,
  bestand: Bestand | null = null,
): Promise<OpenedCopy> {
  const copy = join(runDir, "scopes", `${scope}.sqlite`);
  copyInto(frozen, copy);
  const now = (): Date => new Date();
  const ops = OpsStore.open(runDir, now);
  const scopes = new ScopeStore(scopeStoreOptions(config, { dataDir: runDir, ops, now, log }));
  const close = (): void => {
    scopes.close();
    ops.close();
  };
  try {
    const db = scopes.open(scope);
    const withheld = bestand === null ? null : withhold(db, scope, bestand, searchSettings(config).lexical, now());
    if (!config.search.semantic.enabled) return { db, config, b: null, model: null, ops, vectorsMissing: () => 0, withheld, close };
    const handle = handleOf(config, runDir, log);
    const state = handle === null ? null : await handle.ready;
    if (handle === null || state?.state !== "ready") throw new UseRunError("model-missing", "the model did not load; run `groundnote model fetch`");
    const model = handle.model;
    vectorPrepare(config)(db);
    const failed = await catchUpVectors(db, model, state.embedder, { scope, force: false, now, log, stopped: () => false });
    const vectorsMissing = (): number => missingVectors(db, model).length;
    if (failed > 0 || vectorsMissing() > 0) throw new UseRunError("vectors-incomplete", `scope ${scope}: vectors are missing after the catch-up`);
    return { db, config, b: semanticStageOf(config, handle, log), model: model.id, ops, vectorsMissing, withheld, close };
  } catch (error) {
    close();
    throw error;
  }
}

function copyInto(frozen: string, copy: string): void {
  if (!existsSync(frozen)) throw new UseRunError("frozen-missing", "no frozen copy; run `freeze` first");
  mkdirSync(dirname(copy), { mode: 0o700, recursive: true });
  copyFileSync(frozen, copy);
  chmodSync(copy, 0o600);
}
