import { isAbsolute, join } from "node:path";
import { hasBearerFormat } from "../auth/service-bearer.js";
import { StartupError } from "./errors.js";

export type AuthMode = "cloudflare-access" | "dev-token";

interface CommonEnv {
  configPath: string;
  dataDir: string;
  host: string;
  port: number;
  /** Unix socket of the ops listener, `<data dir>/ops.sock`. */
  opsSocket: string;
  opsToken: string;
  sessionSecret: string;
  /** `GROUNDNOTE_KEY_DIR`; without it reads work and everything that lets data leave fails closed (docs/redaction.md section 9). */
  keyDir: string | undefined;
  /** `GROUNDNOTE_REQUIRE_MOUNTED_DIRS=1`, set by the image: backup, export and key folders must be mounts, see `onRootDevice`. */
  requireMountedDirs: boolean;
  /** `GROUNDNOTE_EVAL_DIR`: the eval set of the nightly run, the server's own setting (docs/memory/quality.md). */
  evalDir: string | undefined;
  /** `GROUNDNOTE_CLAUDE`: the subscription CLI the nightly probe runs with `memory.extraction.runner` external. */
  claudeCommand: string | undefined;
}

export interface DevEnv {
  mcpToken: string;
  approvalToken: string;
  identity: string;
  allowNonLoopback: boolean;
}

export type Env =
  | (CommonEnv & { authMode: "cloudflare-access" })
  | (CommonEnv & { authMode: "dev-token"; dev: DevEnv });

export type RawEnv = Readonly<Record<string, string | undefined>>;

export const MIN_SECRET_LENGTH = 32;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host);
}

function secret(raw: RawEnv, name: string): string {
  const value = raw[name];
  if (value === undefined || value === "") {
    throw new StartupError("secret-missing", `${name} is required`);
  }
  if (value.length < MIN_SECRET_LENGTH) {
    throw new StartupError(
      "secret-too-short",
      `${name} must be at least ${String(MIN_SECRET_LENGTH)} characters`,
    );
  }
  return value;
}

function port(raw: RawEnv, name: string, fallback: number): number {
  const value = raw[name];
  if (value === undefined || value === "") return fallback;
  if (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
    throw new StartupError("invalid-env", `${name} must be a port number between 1 and 65535`);
  }
  return Number(value);
}

/** File name of the ops socket inside the data directory (architecture section 11). */
export const OPS_SOCKET = "ops.sock";

/**
 * Bytes `sun_path` holds, the terminating null byte included: 104 on macOS and the BSDs, 108 on
 * Linux and elsewhere. A longer socket path cannot be bound or connected to.
 */
function socketPathLimit(platform: NodeJS.Platform): number {
  return platform === "darwin" || platform === "freebsd" || platform === "openbsd" || platform === "netbsd" ? 104 : 108;
}

/** `{bytes, limit}` when `path` (UTF-8 plus the null byte) does not fit `sun_path` on `platform`, else `null`. Pure. */
export function socketPathTooLong(path: string, platform: NodeJS.Platform): { bytes: number; limit: number } | null {
  const bytes = Buffer.byteLength(path, "utf8") + 1;
  const limit = socketPathLimit(platform);
  return bytes > limit ? { bytes, limit } : null;
}

/** Refuses an ops socket path the platform cannot bind, before `listen` or `connect` fails with a bare EINVAL. */
export function checkOpsSocketPath(path: string, platform: NodeJS.Platform = process.platform): void {
  const tooLong = socketPathTooLong(path, platform);
  if (tooLong === null) return;
  throw new StartupError(
    "ops-socket-path-too-long",
    `${path} is ${String(tooLong.bytes)} bytes with the terminating null byte, over the ${String(tooLong.limit)}-byte Unix socket limit on ${platform}; choose a shorter GROUNDNOTE_DATA_DIR`,
  );
}

function refuseOpsPort(raw: RawEnv): void {
  if (raw.GROUNDNOTE_OPS_PORT === undefined) return;
  throw new StartupError(
    "invalid-env",
    `unset GROUNDNOTE_OPS_PORT: the ops listener is the Unix socket ${OPS_SOCKET} in the data directory`,
  );
}

function text(raw: RawEnv, name: string, fallback: string): string {
  const value = raw[name];
  return value === undefined || value === "" ? fallback : value;
}

function flag(raw: RawEnv, name: string): boolean {
  const value = raw[name];
  if (value === undefined || value === "" || value === "false") return false;
  if (value === "true") return true;
  throw new StartupError("invalid-env", `${name} must be "true" or "false"`);
}

function assertDistinct(secrets: readonly (readonly [string, string])[]): void {
  for (const [i, [nameA, valueA]] of secrets.entries()) {
    for (const [nameB, valueB] of secrets.slice(i + 1)) {
      if (valueA === valueB) {
        throw new StartupError("secrets-equal", `${nameA} and ${nameB} must differ`);
      }
    }
  }
}

function devVariablesSet(raw: RawEnv): string[] {
  return Object.keys(raw)
    .filter((key) => key.startsWith("GROUNDNOTE_DEV_") && raw[key] !== undefined)
    .sort();
}

/** The image creates its folders so that named volumes inherit their owner; without a volume they must not count (architecture section 3). */
export const mountedDirsRequired = (raw: RawEnv): boolean => raw.GROUNDNOTE_REQUIRE_MOUNTED_DIRS === "1";

/** `GROUNDNOTE_KEY_DIR` as given: optional, absolute; the overlap with data and backup folders needs the config, see `checkKeyDir`. */
export function keyDirOf(raw: RawEnv): string | undefined {
  const value = raw.GROUNDNOTE_KEY_DIR;
  if (value === undefined || value === "") return undefined;
  if (!isAbsolute(value)) throw new StartupError("key-dir-invalid", "GROUNDNOTE_KEY_DIR must be an absolute path");
  return value;
}

function absoluteOf(raw: RawEnv, name: string): string | undefined {
  const value = raw[name];
  if (value === undefined || value === "") return undefined;
  if (!isAbsolute(value)) throw new StartupError("invalid-env", `${name} must be an absolute path`);
  return value;
}

/** Reads and checks the process environment (section 3 of the architecture). */
export function parseEnv(raw: RawEnv): Env {
  const mode = raw.GROUNDNOTE_AUTH_MODE;
  if (mode === undefined || mode === "") {
    throw new StartupError("auth-mode-missing", "GROUNDNOTE_AUTH_MODE is required");
  }
  if (mode !== "cloudflare-access" && mode !== "dev-token") {
    throw new StartupError(
      "auth-mode-unknown",
      'GROUNDNOTE_AUTH_MODE must be "cloudflare-access" or "dev-token"',
    );
  }

  refuseOpsPort(raw);
  const dataDir = text(raw, "GROUNDNOTE_DATA_DIR", "./data");
  const common: CommonEnv = {
    configPath: text(raw, "GROUNDNOTE_CONFIG", "./groundnote.json"),
    dataDir,
    host: text(raw, "GROUNDNOTE_HOST", "127.0.0.1"),
    port: port(raw, "GROUNDNOTE_PORT", 8794),
    opsSocket: join(dataDir, OPS_SOCKET),
    opsToken: secret(raw, "GROUNDNOTE_OPS_TOKEN"),
    sessionSecret: secret(raw, "GROUNDNOTE_SESSION_SECRET"),
    keyDir: keyDirOf(raw),
    requireMountedDirs: mountedDirsRequired(raw),
    evalDir: absoluteOf(raw, "GROUNDNOTE_EVAL_DIR"),
    claudeCommand: absoluteOf(raw, "GROUNDNOTE_CLAUDE"),
  };

  if (mode === "cloudflare-access") {
    const dev = devVariablesSet(raw);
    if (dev.length > 0) {
      throw new StartupError(
        "dev-variable-in-access-mode",
        `unset ${dev.join(", ")} in cloudflare-access mode`,
      );
    }
    assertDistinct([
      ["GROUNDNOTE_OPS_TOKEN", common.opsToken],
      ["GROUNDNOTE_SESSION_SECRET", common.sessionSecret],
    ]);
    return { ...common, authMode: mode };
  }

  const dev: DevEnv = {
    mcpToken: secret(raw, "GROUNDNOTE_DEV_MCP_TOKEN"),
    approvalToken: secret(raw, "GROUNDNOTE_DEV_APPROVAL_TOKEN"),
    identity: text(raw, "GROUNDNOTE_DEV_IDENTITY", "").toLowerCase(),
    allowNonLoopback: flag(raw, "GROUNDNOTE_DEV_ALLOW_NON_LOOPBACK"),
  };
  if (!EMAIL.test(dev.identity)) {
    throw new StartupError("invalid-env", "GROUNDNOTE_DEV_IDENTITY must be an email address");
  }
  // The MCP reader takes a bearer in either format for a grant (§5.1, D433), so the dev token must have neither.
  if (hasBearerFormat(dev.mcpToken)) {
    throw new StartupError("dev-token-format", "GROUNDNOTE_DEV_MCP_TOKEN must not have the format of a gn_ or gna_ bearer");
  }
  assertDistinct([
    ["GROUNDNOTE_OPS_TOKEN", common.opsToken],
    ["GROUNDNOTE_SESSION_SECRET", common.sessionSecret],
    ["GROUNDNOTE_DEV_MCP_TOKEN", dev.mcpToken],
    ["GROUNDNOTE_DEV_APPROVAL_TOKEN", dev.approvalToken],
  ]);
  if (!isLoopbackHost(common.host) && !dev.allowNonLoopback) {
    throw new StartupError(
      "non-loopback-host",
      "dev-token mode binds only to 127.0.0.1, ::1 or localhost unless GROUNDNOTE_DEV_ALLOW_NON_LOOPBACK=true",
    );
  }
  return { ...common, authMode: mode, dev };
}

export interface OpsClientEnv {
  opsSocket: string;
  opsToken: string;
}

/** The part of the environment the `groundnote` CLI needs to reach the ops listener. */
export function parseOpsClientEnv(raw: RawEnv): OpsClientEnv {
  refuseOpsPort(raw);
  return {
    opsSocket: join(text(raw, "GROUNDNOTE_DATA_DIR", "./data"), OPS_SOCKET),
    opsToken: secret(raw, "GROUNDNOTE_OPS_TOKEN"),
  };
}

/** Every secret of the parsed environment, for the check that another secret differs from them. */
function envSecrets(env: Env): [string, string][] {
  const common: [string, string][] = [
    ["GROUNDNOTE_OPS_TOKEN", env.opsToken],
    ["GROUNDNOTE_SESSION_SECRET", env.sessionSecret],
  ];
  if (env.authMode === "cloudflare-access") return common;
  return [...common, ["GROUNDNOTE_DEV_MCP_TOKEN", env.dev.mcpToken], ["GROUNDNOTE_DEV_APPROVAL_TOKEN", env.dev.approvalToken]];
}

/**
 * `TYPESAFE_API_KEY` of stage c (docs/search/stages-b-c.md §8): required when at least one scope can
 * run c, then distinct from every other secret; `null` otherwise. The key comes only from the
 * environment and is never logged. Its length is not checked: the provider defines its format.
 */
export function rerankerKey(raw: RawEnv, env: Env, scopes: readonly string[]): string | null {
  if (scopes.length === 0) return null;
  const value = raw.TYPESAFE_API_KEY;
  if (value === undefined || value === "") {
    throw new StartupError("reranker-key-missing", `TYPESAFE_API_KEY is required: the reranker can run in ${scopes.join(", ")}`);
  }
  assertDistinct([...envSecrets(env), ["TYPESAFE_API_KEY", value]]);
  return value;
}
