import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync, type Stats } from "node:fs";
import { dirname, join, relative, isAbsolute, resolve, sep } from "node:path";
import { checkOpsSocketPath, OPS_SOCKET, parseEnv, rerankerKey, type Env, type RawEnv } from "./env.js";
import { StartupError } from "./errors.js";
import type { ModelDirReason } from "../search/semantic/embedder.js";
import { feederSecrets, type FeederSecrets } from "./feeders.js";
import { loadConfigFile, modelDirOf, rerankerScopes, type Config } from "./file.js";
import { MIN_CLICKUP_SECRET } from "../connectors/clickup/webhook.js";

/** A start that goes on but runs with less than configured; logged by the caller. */
export interface StartupWarning {
  code: "reranker-not-allowed";
  message: string;
}

export interface Startup {
  env: Env;
  config: Config;
  /** `TYPESAFE_API_KEY` when a scope can run stage c, else null; never logged. */
  typesafeApiKey: string | null;
  /** One entry per configured feeder (docs/feeders.md §4); never logged. */
  feederSecrets: FeederSecrets;
  warnings: StartupWarning[];
}

/** Group and other permission bits; any of them set means another local user may get in. */
const SHARED_BITS = 0o077;
/** SQLite files: the database and its WAL, shared-memory and rollback-journal companions. */
const SQLITE_FILE = /\.sqlite(-wal|-shm|-journal)?$/;

/** Refusals that need both the environment and the config file. */
export function checkModeAgainstConfig(env: Env, config: Config): void {
  if (env.authMode !== "cloudflare-access") return;
  if (config.access === undefined) {
    throw new StartupError("access-missing", "cloudflare-access mode needs `access` in the config");
  }
  if (!config.public_url.startsWith("https://")) {
    throw new StartupError("public-url-not-https", "cloudflare-access mode needs an https public_url");
  }
  if (!config.access.team_domain.startsWith("https://")) {
    throw new StartupError("team-domain-not-https", "cloudflare-access mode needs an https access.team_domain");
  }
}

function realOrAbsolute(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function within(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** The first of `others` that overlaps the key directory, in either direction; `null` when none does. */
export function keyDirOverlap(root: string, others: readonly string[]): string | null {
  const real = realOrAbsolute(root);
  for (const other of others) {
    const path = realOrAbsolute(other);
    if (within(real, path) || within(path, real)) return other;
  }
  return null;
}

/**
 * Whether a folder shares its device with `/`, so nothing is mounted there and in a container its files
 * go with the container's layer. A missing folder is no mount either.
 */
export function onRootDevice(path: string): boolean {
  try {
    return statSync(path).dev === statSync("/").dev;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return true;
    throw error;
  }
}

/** The identities must not travel with what they protect (docs/redaction.md section 9), and must not vanish with the container. */
export function checkKeyDir(env: Env, config: Config, onRoot: (path: string) => boolean = onRootDevice): void {
  if (env.keyDir === undefined) return;
  if (env.requireMountedDirs && onRoot(env.keyDir)) {
    throw new StartupError("key-dir-invalid", `GROUNDNOTE_KEY_DIR ${env.keyDir} lies on the same device as /: mount a volume there, or the keys are gone with the container`);
  }
  const others = [env.dataDir, ...(config.backup.kind === "copy" ? [config.backup.directory] : []), ...(config.backup.export_directory === undefined ? [] : [config.backup.export_directory])];
  const overlap = keyDirOverlap(env.keyDir, others);
  if (overlap !== null) throw new StartupError("key-dir-invalid", `GROUNDNOTE_KEY_DIR overlaps ${overlap}; keep the identities outside the data, backup and export folders`);
}

/** Every directory and file the process creates from here on is private to its user (threat model F2). */
export function restrictUmask(): void {
  process.umask(0o077);
}

export function ensureWritableDir(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    accessSync(dir, constants.W_OK);
  } catch (error) {
    throw new StartupError("data-dir-not-writable", `${dir} is not a writable directory`, {
      cause: error,
    });
  }
}

function refuseShared(path: string, fix: string): void {
  if ((statSync(path).mode & SHARED_BITS) !== 0) {
    throw new StartupError("data-dir-permissions", `${path} is group- or world-accessible; run \`${fix} ${path}\``);
  }
}

/**
 * Refuses a data directory, or a SQLite file in it or in `scopes/`, that grants any access to
 * group or others (threat model F2).
 */
export function checkDataDirPermissions(dir: string): void {
  refuseShared(dir, "chmod 700");
  const scopes = join(dir, "scopes");
  const dirs = [dir];
  if (readdirSync(dir).includes("scopes") && statSync(scopes).isDirectory()) {
    refuseShared(scopes, "chmod 700");
    dirs.push(scopes);
  }
  for (const parent of dirs) {
    for (const name of readdirSync(parent)) {
      if (SQLITE_FILE.test(name)) refuseShared(join(parent, name), "chmod 600");
    }
  }
}

/** Scope files are the backup unit; model files inside `scopes/` would mix with them. */
export function checkModelDir(config: Config, dataDir: string): void {
  if (!config.search.semantic.enabled) return;
  const rel = relative(join(dataDir, "scopes"), modelDirOf(config, dataDir));
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    throw new StartupError("config-invalid", "search.semantic.model_dir must not be inside the scopes directory");
  }
}

/** Group and other write bits: another local user could swap the model files the process loads. */
const SHARED_WRITE_BITS = 0o022;

/** What is wrong with the model directory: the kind for stage b's reason, the detail with the path for the log. */
export interface ModelDirProblem {
  reason: ModelDirReason;
  detail: string;
}

/** Why `stat` of an entry in the model directory is unsafe, or null: symlink, foreign owner, shared write. */
function unsafeEntry(path: string, stat: Stats, uid: number | undefined): ModelDirProblem | null {
  if (stat.isSymbolicLink()) return { reason: "model-dir-symlink", detail: `${path} is a symlink; model files must be real files in the model directory` };
  if (stat.uid !== uid) return { reason: "model-dir-owner", detail: `${path} is not owned by this user` };
  if ((stat.mode & SHARED_WRITE_BITS) !== 0) return { reason: "model-dir-writable", detail: `${path} is group- or world-writable; run \`chmod go-w ${path}\`` };
  return null;
}

/** Same rule as the ops socket's parents (ops/cli-run.ts): owned by root or this user, not writable by others unless sticky. */
function unsafeParent(path: string, uid: number | undefined): ModelDirProblem | null {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return { reason: "model-dir-parent", detail: `parent ${path} is not a directory` };
  if (stat.uid !== 0 && stat.uid !== uid) return { reason: "model-dir-parent", detail: `parent ${path} is not owned by root or this user` };
  const othersWrite = (stat.mode & SHARED_WRITE_BITS) !== 0 && (stat.mode & 0o1000) === 0;
  return othersWrite ? { reason: "model-dir-parent", detail: `parent ${path} is writable by other users` } : null;
}

function inside(parent: string, path: string): boolean {
  const rel = relative(parent, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isFsError(error: unknown): error is NodeJS.ErrnoException & { code: string } {
  return error instanceof Error && typeof (error as NodeJS.ErrnoException).code === "string";
}

/**
 * The model directory outside the data directory gets the permission check of the data directory
 * (threat model F2), because the process executes what it loads from there: resolved to its real
 * path, it and every entry below it belong to this user, are not group- or world-writable and are
 * no symlinks (no walk can loop or leave the directory); every parent is owned by root or this
 * user and not writable by others unless sticky. Null when fine, inside the data directory (covered
 * by the data-dir check and the umask) or not there yet (the loader reports a missing model). A
 * problem is no refusal: stage b stays `failed` with a warning (stages-b-c.md §8); so is a path the
 * check cannot read (EACCES), which ends the start no more than a writable one does. `owner` is the
 * service's user: the service itself by default; doctor run as root names it.
 */
export function modelDirPermissionProblem(config: Config, dataDir: string, owner: number | undefined = process.getuid?.()): { dir: string; problem: ModelDirProblem | null } {
  const configured = modelDirOf(config, dataDir);
  if (!config.search.semantic.enabled || !existsSync(configured)) return { dir: configured, problem: null };
  let dir = configured;
  try {
    // The loader gets this resolved path, so a symlink swapped after the check cannot redirect it.
    dir = realpathSync(configured);
    return { dir, problem: resolvedDirProblem(dir, dataDir, owner) };
  } catch (error) {
    if (!isFsError(error)) throw error;
    return { dir, problem: { reason: "model-dir-unreadable", detail: `cannot check ${error.path ?? dir}: ${error.code}` } };
  }
}

function resolvedDirProblem(dir: string, dataDir: string, uid: number | undefined): ModelDirProblem | null {
  if (inside(existsSync(dataDir) ? realpathSync(dataDir) : dataDir, dir)) return null;
  for (let parent = dirname(dir); ; parent = dirname(parent)) {
    const problem = unsafeParent(parent, uid);
    if (problem !== null) return problem;
    if (dirname(parent) === parent) break;
  }
  const pending = [dir];
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    const stat = lstatSync(path);
    const problem = unsafeEntry(path, stat, uid);
    if (problem !== null) return problem;
    if (stat.isDirectory()) pending.push(...readdirSync(path).map((name) => join(path, name)));
  }
  return null;
}

/** Scopes that switch the reranker on without allowing its provider (stages-b-c.md §8). */
export function startupWarnings(config: Config): StartupWarning[] {
  if (!config.search.reranker.enabled) return [];
  return config.scopes
    .filter((s) => s.reranker && !s.providers_allowed.includes("typesafe"))
    .map((s) => ({ code: "reranker-not-allowed", message: `scope ${s.name} sets reranker but does not allow provider typesafe` }));
}

/**
 * The variables the connectors name (docs/memory.md §12): a token is required, as is a ClickUp webhook
 * secret of at least {@link MIN_CLICKUP_SECRET} characters once it is named. Without this the event
 * route would answer every delivery with a silent 404. A Notion webhook secret may still be missing:
 * the verification token arrives before it exists.
 */
export function checkConnectorSecrets(config: Pick<Config, "connectors">, raw: RawEnv): void {
  const value = (name: string): string => raw[name] ?? "";
  /** Token value → the variable of the ingest connector holding it (D401); the value itself is never named. */
  const ingestTokens = new Map<string, string>();
  for (const connector of config.connectors) {
    if ("token_env" in connector && value(connector.token_env) === "") {
      throw new StartupError("connector-secret-missing", `${connector.token_env} is required by connector ${connector.id}`);
    }
    if (connector.kind === "ingest") {
      const holder = ingestTokens.get(value(connector.token_env));
      if (holder !== undefined) throw new StartupError("connector-token-shared", `${holder} and ${connector.token_env} hold the same token`);
      ingestTokens.set(value(connector.token_env), connector.token_env);
    }
    if (connector.kind !== "handoff" || connector.webhook_secret_env === undefined) continue;
    const secret = value(connector.webhook_secret_env);
    if (secret === "") throw new StartupError("connector-secret-missing", `${connector.webhook_secret_env} is required by connector ${connector.id}`);
    if (secret.length < MIN_CLICKUP_SECRET) {
      throw new StartupError("connector-secret-too-short", `${connector.webhook_secret_env} must be at least ${String(MIN_CLICKUP_SECRET)} characters`);
    }
  }
}

/**
 * The key of the internal extraction runner (D355) and of the batch runner (D415), which runs in the service whichever
 * runner takes the live jobs: without it the runner would stay off without a word and jobs would pile up until
 * `extraction-overdue` hours later. An empty value counts as missing.
 */
export function checkExtractionSecret(config: Pick<Config, "memory">, raw: RawEnv): void {
  const e = config.memory.extraction;
  const batch = Object.values(config.memory.scopes).some((s) => s.extraction_batch);
  if (!e.enabled || (e.runner !== "internal" && !batch) || e.api_key_env === undefined) return;
  if ((raw[e.api_key_env] ?? "") === "") {
    throw new StartupError("extraction-secret-missing", `${e.api_key_env} is required by memory.extraction with ${e.runner === "internal" ? "runner internal" : "extraction_batch"}`);
  }
}

export function loadStartup(raw: RawEnv): Startup {
  restrictUmask();
  const env = parseEnv(raw);
  const config = loadConfigFile(env.configPath);
  checkModeAgainstConfig(env, config);
  checkKeyDir(env, config);
  checkModelDir(config, env.dataDir);
  const typesafeApiKey = rerankerKey(raw, env, rerankerScopes(config));
  const secrets = feederSecrets(config, raw);
  checkConnectorSecrets(config, raw);
  checkExtractionSecret(config, raw);
  ensureWritableDir(env.dataDir);
  checkDataDirPermissions(env.dataDir);
  // The service binds the path as given; the CLI connects to the resolved real one (cli-ops-client.ts).
  checkOpsSocketPath(env.opsSocket);
  checkOpsSocketPath(join(realpathSync(env.dataDir), OPS_SOCKET));
  return { env, config, typesafeApiKey, feederSecrets: secrets, warnings: startupWarnings(config) };
}
