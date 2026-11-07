import { lstatSync, realpathSync, type Stats } from "node:fs";
import { request as httpRequest } from "node:http";
import { basename, dirname, join, resolve } from "node:path";
import { checkOpsSocketPath, parseOpsClientEnv, type RawEnv } from "../config/env.js";
import { StartupError } from "../config/errors.js";
import { CommandError, type OpsCall, type OpsReply } from "./cli-io.js";

type SocketCheck = { ok: true; path: string } | { ok: false; code: "ops-unreachable" | "ops-socket-untrusted"; message: string };

function lstatOrMissing(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** Only root or this user may own a parent, and it is not writable by others unless sticky (like /tmp). */
function safeParent(stat: Stats, uid: number | undefined): boolean {
  const ownerOk = stat.uid === 0 || stat.uid === uid;
  const othersWrite = (stat.mode & 0o022) !== 0;
  return stat.isDirectory() && !stat.isSymbolicLink() && ownerOk && (!othersWrite || (stat.mode & 0o1000) !== 0);
}

/**
 * Decides where the token may go, before any byte is sent (threat model R7). The data dir is
 * resolved to its real absolute path and must itself be no symlink, be owned by this user and be
 * 0700; every parent must be safe. Then nobody else can place or swap `ops.sock` between this
 * check and the connect, which uses the resolved path. The socket must be a real socket of this
 * user; a missing one is "not reachable", never a pass.
 */
export function checkOpsSocket(socketPath: string): SocketCheck {
  const uid = process.getuid?.();
  const untrusted = (message: string): SocketCheck => ({ ok: false, code: "ops-socket-untrusted", message });
  const dir = resolve(dirname(socketPath));
  const dirStat = lstatOrMissing(dir);
  if (dirStat === undefined) return { ok: false, code: "ops-unreachable", message: `no data directory at ${dir}` };
  if (dirStat.isSymbolicLink()) return untrusted(`data directory ${dir} is a symlink`);
  const real = realpathSync(dir);
  const realStat = lstatSync(real);
  if (!realStat.isDirectory() || realStat.uid !== uid || (realStat.mode & 0o077) !== 0) {
    return untrusted(`data directory ${real} must be a directory owned by this user with mode 0700`);
  }
  for (let parent = dirname(real); ; parent = dirname(parent)) {
    if (!safeParent(lstatSync(parent), uid)) return untrusted(`parent ${parent} is writable by other users`);
    if (dirname(parent) === parent) break;
  }
  const socket = join(real, basename(socketPath));
  const stat = lstatOrMissing(socket);
  if (stat === undefined) return { ok: false, code: "ops-unreachable", message: `no ops listener at ${socket}` };
  if (stat.isSymbolicLink() || !stat.isSocket() || stat.uid !== uid) {
    return untrusted(`${socket} is not a socket owned by this user`);
  }
  return { ok: true, path: socket };
}

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** One request to the ops listener over its Unix socket; no TCP is involved (threat model R7). */
function request(socketPath: string, method: "GET" | "POST", path: string, token: string, body: unknown): Promise<OpsReply> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers: Record<string, string | number> = { authorization: `Bearer ${token}` };
  if (payload !== undefined) {
    headers["content-type"] = "application/json";
    headers["content-length"] = Buffer.byteLength(payload);
  }
  return new Promise((done, reject) => {
    const req = httpRequest({ socketPath, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        done({ status: res.statusCode ?? 0, body: parseBody(Buffer.concat(chunks).toString("utf8")) });
      });
      res.on("error", reject);
    });
    req.on("error", (error: NodeJS.ErrnoException) => {
      const unreachable = error.code === "ENOENT" || error.code === "ECONNREFUSED" || error.code === "EACCES";
      reject(unreachable ? new CommandError("ops-unreachable", `no ops listener at ${socketPath} (${error.code ?? ""})`) : error);
    });
    req.end(payload);
  });
}

/** Runs a step of the environment or path checks; a refusal is exit 1 with its own code, like `credentials-*`. */
function refused<T>(step: () => T): T {
  try {
    return step();
  } catch (error) {
    if (error instanceof StartupError) throw new CommandError(error.reason, error.message.slice(error.reason.length + 2));
    throw error;
  }
}

/**
 * The ops caller of this invocation: reads `GROUNDNOTE_DATA_DIR` and `GROUNDNOTE_OPS_TOKEN` and sends
 * the token only after `checkOpsSocket` accepted the socket. A missing or short token, the removed
 * `GROUNDNOTE_OPS_PORT` and a socket path longer than `sun_path` are exit 1 with their startup code.
 */
export function opsCaller(raw: RawEnv): OpsCall {
  return async (method, path, body) => {
    const env = refused(() => parseOpsClientEnv(raw));
    // A path the service could not bind: named here instead of a later `ops-unreachable` or EINVAL.
    refused(() => {
      checkOpsSocketPath(resolve(env.opsSocket));
    });
    const socket = checkOpsSocket(env.opsSocket);
    if (!socket.ok) throw new CommandError(socket.code, socket.message);
    refused(() => {
      checkOpsSocketPath(socket.path);
    });
    return request(socket.path, method, path, env.opsToken, body);
  };
}
