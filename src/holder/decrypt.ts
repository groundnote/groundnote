import { spawn } from "node:child_process";
import { accessSync, constants, realpathSync, statSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import { ownershipProblem } from "../sealed/keygen-path.js";
import type { HolderConfig } from "./config.js";

/**
 * The own unwrap of the always-on holder (docs/architecture.md §16.5, §16.14 4e-2): `age` with `age-plugin-se`
 * decrypts the whole blob with the holder's own identity alone. The plaintext lives in memory only: no `-o`, no
 * temporary file, never logged; the caller zeroes it after the check. The X25519 adapter of the tests lies under
 * `test/holder/`, since AT-S3 keeps `src/keys/**` out of the holder's import closure.
 */

export type DecryptCode = "sealed-blob-unwrap" | "sealed-blob-decrypt-bound";
export type DecryptResult = { ok: true; plain: Buffer } | { ok: false; code: DecryptCode };
/** Decrypts `blob`; the padded plaintext is exactly `sizeBucket` bytes long, so more is cut off as a failure. */
export type DecryptPort = (blob: Uint8Array, sizeBucket: number) => Promise<DecryptResult>;

/** The time one decryption may take (proposed in 4e-2). */
export const DECRYPT_TIMEOUT_MS = 60_000;
export const AGE_PLUGIN_NAME = "age-plugin-se";

export type AgePathCode = "sealed-age-missing" | "sealed-age-untrusted";

/** The resolved paths `age` is started with; only `trustedAge` makes one. */
export interface TrustedAge {
  bin: string;
  identity: string;
  /** The directory of the plugin's resolved path, the only `PATH` the child gets. */
  pluginDir: string;
}

export interface TrustCheck {
  /** The holder user. */
  uid: number;
  /** `statSync`; a test passes one that reports root for the levels above its tmpdir, since a test cannot chown. */
  statOf?: (path: string) => Stats;
}

/**
 * One path as `trustedSshKeygen` checks it (D421, D424): absolute, resolved with `realpath`, a regular file the holder
 * may use, the file and every directory above it owned by root or the holder user and writable by neither group nor
 * others; a sticky directory is no exception.
 */
function trustedPath(configured: string, mode: number, rights: TrustCheck): { ok: true; path: string } | { ok: false; code: AgePathCode; detail: string } {
  const statOf = rights.statOf ?? statSync;
  if (!isAbsolute(configured)) return { ok: false, code: "sealed-age-missing", detail: `${configured} is not an absolute path` };
  let path: string;
  try {
    path = realpathSync(configured);
    accessSync(path, mode);
  } catch {
    return { ok: false, code: "sealed-age-missing", detail: `nothing usable at ${configured}` };
  }
  if (!statOf(path).isFile()) return { ok: false, code: "sealed-age-missing", detail: `${path} is no file` };
  for (let element = path; ; element = dirname(element)) {
    const problem = ownershipProblem(statOf(element), rights.uid);
    if (problem !== null) return { ok: false, code: "sealed-age-untrusted", detail: `${element} is ${problem}` };
    if (dirname(element) === element) return { ok: true, path };
  }
}

/**
 * `age`, its plugin and the identity of the holder's file, each checked like `trustedSshKeygen`; the resolved plugin
 * must be named `age-plugin-se`, since `age` finds it by that name in `PATH`.
 */
export function trustedAge(config: Pick<HolderConfig, "identity" | "age">, rights: TrustCheck): { ok: true; age: TrustedAge } | { ok: false; code: AgePathCode; detail: string } {
  const bin = trustedPath(config.age.bin, constants.X_OK, rights);
  if (!bin.ok) return bin;
  const plugin = trustedPath(config.age.plugin, constants.X_OK, rights);
  if (!plugin.ok) return plugin;
  if (basename(plugin.path) !== AGE_PLUGIN_NAME) return { ok: false, code: "sealed-age-untrusted", detail: `${plugin.path} is not named ${AGE_PLUGIN_NAME}` };
  const identity = trustedPath(config.identity, constants.R_OK, rights);
  if (!identity.ok) return identity;
  return { ok: true, age: { bin: bin.path, identity: identity.path, pluginDir: dirname(plugin.path) } };
}

/**
 * The production port: `age -d -i <identity>`, the blob on stdin, the plaintext from stdout into one buffer of at most
 * `sizeBucket` bytes, stderr not read. The child's environment is exactly `PATH`; it is killed past `timeoutMs` or as
 * soon as stdout passes the bucket (`sealed-blob-decrypt-bound`). Every chunk is zeroed once copied, the buffer on any
 * failure.
 */
export function ageDecrypter(age: TrustedAge, options: { timeoutMs?: number } = {}): DecryptPort {
  return (blob, sizeBucket) =>
    new Promise((done) => {
      // The plaintext of an age file is shorter than the file, so a larger bucket never needs more room.
      const bound = Math.min(sizeBucket, blob.length);
      const plain = Buffer.alloc(bound);
      let at = 0;
      let cut: DecryptCode | null = null;
      const child = spawn(age.bin, ["-d", "-i", age.identity], { shell: false, env: { PATH: age.pluginDir }, stdio: ["pipe", "pipe", "ignore"] });
      const kill = (code: DecryptCode): void => {
        cut ??= code;
        child.kill("SIGKILL");
      };
      const timer = setTimeout(() => {
        kill("sealed-blob-decrypt-bound");
      }, options.timeoutMs ?? DECRYPT_TIMEOUT_MS);
      child.stdout.on("data", (chunk: Buffer) => {
        if (cut === null && at + chunk.length <= bound) {
          chunk.copy(plain, at);
          at += chunk.length;
        } else kill("sealed-blob-decrypt-bound");
        chunk.fill(0);
      });
      // A child that ends before it read the whole blob closes stdin; its exit code below decides, not the broken pipe.
      child.stdin.on("error", () => undefined);
      const fail = (code: DecryptCode): void => {
        clearTimeout(timer);
        plain.fill(0);
        done({ ok: false, code });
      };
      child.on("error", () => {
        fail("sealed-blob-unwrap");
      });
      child.on("close", (exit) => {
        if (cut !== null) fail(cut);
        else if (exit !== 0) fail("sealed-blob-unwrap");
        else {
          clearTimeout(timer);
          done({ ok: true, plain: plain.subarray(0, at) });
        }
      });
      child.stdin.end(blob);
    });
}
