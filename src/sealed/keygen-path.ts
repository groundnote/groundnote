import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";

/**
 * The configurable `ssh-keygen` of the CLI and the holders (D421, D424): resolved with `realpath`, the file and every
 * parent directory owned by root or the own user and writable by neither group nor others. A sticky directory such as
 * `/tmp` is no exception: whoever may create a file there may also create the one the path names before it exists.
 * `modelDirPermissionProblem` in `src/config/startup.ts` is not reused: it wants the own user as owner (the image path
 * belongs to root) and admits sticky directories.
 */

export type KeygenPathCode = "sealed-ssh-keygen-missing" | "sealed-ssh-keygen-untrusted";
export type KeygenPathResult = { ok: true; path: string } | { ok: false; code: KeygenPathCode; detail: string };

/** What is wrong with one path element owned by `owner` with `mode`, for the user `uid`; null when nothing. */
export function ownershipProblem(entry: { uid: number; mode: number }, uid: number): string | null {
  if (entry.uid !== 0 && entry.uid !== uid) return "owned by another user";
  if ((entry.mode & 0o022) !== 0) return "writable by group or others";
  return null;
}

/** The resolved path of `configured`, or why it may not decide which signature is good. */
export function trustedSshKeygen(configured: string, uid: number = process.getuid?.() ?? -1): KeygenPathResult {
  if (!isAbsolute(configured)) return { ok: false, code: "sealed-ssh-keygen-missing", detail: "the path of ssh-keygen must be absolute" };
  let path: string;
  try {
    path = realpathSync(configured);
    accessSync(path, constants.X_OK);
  } catch {
    return { ok: false, code: "sealed-ssh-keygen-missing", detail: `no executable ssh-keygen at ${configured}` };
  }
  const file = statSync(path);
  if (!file.isFile()) return { ok: false, code: "sealed-ssh-keygen-missing", detail: `${path} is no file` };
  for (let element = path; ; element = dirname(element)) {
    const problem = ownershipProblem(statSync(element), uid);
    if (problem !== null) return { ok: false, code: "sealed-ssh-keygen-untrusted", detail: `${element} is ${problem}` };
    if (dirname(element) === element) return { ok: true, path };
  }
}
