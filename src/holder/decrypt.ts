import { spawn } from "node:child_process";
import { accessSync, constants, realpathSync, statSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import { ownershipProblem } from "../sealed/keygen-path.js";
import type { HolderConfig } from "./config.js";

/**
 * The own unwrap of the always-on holder (docs/architecture.md §16.5, §16.14 4e-2): `age` with `age-plugin-se`
 * decrypts the whole blob with the holder's own identity alone. The plaintext stays in memory only: no `-o`, no
 * temporary file, never logged; the caller zeroes it after the check. The X25519 adapter of the tests lies under
 * `test/holder/`, since AT-S3 keeps `src/keys/**` out of the holder's import closure.
 */

/** A finding about the blob (signed `ok: false`), or a passing failure (`-transient`), which is never signed (4e-2). */
export type DecryptCode = "sealed-blob-unwrap" | "sealed-blob-decrypt-bound" | "sealed-blob-decrypt-transient";
export type DecryptResult = { ok: true; plain: Buffer } | { ok: false; code: DecryptCode };
/** Decrypts `blob`; the padded plaintext is exactly `sizeBucket` bytes long, so more is cut off as a failure. `signal` ends the round. */
export type DecryptPort = (blob: Uint8Array, sizeBucket: number, signal?: AbortSignal) => Promise<DecryptResult>;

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
  // The identity names the Secure Enclave key; nobody but the holder user needs to read it (S3 of the 4e-2 review).
  if (((rights.statOf ?? statSync)(identity.path).mode & 0o044) !== 0) return { ok: false, code: "sealed-age-untrusted", detail: `${identity.path} is readable by group or others (chmod 600)` };
  return { ok: true, age: { bin: bin.path, identity: identity.path, pluginDir: dirname(plugin.path) } };
}

/**
 * What `age` says on stderr when the plugin or its hardware is not there (age 1.x, age-plugin-se): only these exits are
 * passing. Every other exit is a finding about the file, so a blob a host made to fail with an unknown message is
 * signed `ok: false` and cannot stay unsigned (fail-closed).
 */
const LOCAL_TRANSIENT = /executable file not found in \$PATH|Secure Enclave is not available|failed to start plugin/;
const STDERR_BYTES = 4096;

/**
 * The production port: `age -d -i <identity>`, the blob on stdin, the plaintext from stdout into one buffer of at most
 * `sizeBucket` bytes, the first 4 KiB of stderr to tell a missing plugin from a finding about the file. The child's
 * environment is exactly `PATH`. Past the bucket it is killed with `sealed-blob-decrypt-bound` (a finding); past
 * `timeoutMs`, when `signal` aborts, when it cannot start or names a missing plugin it is
 * `sealed-blob-decrypt-transient`; any other exit is `sealed-blob-unwrap`. Every chunk is zeroed once copied, the buffers on any failure.
 */
export function ageDecrypter(age: TrustedAge, options: { timeoutMs?: number } = {}): DecryptPort {
  return (blob, sizeBucket, signal) =>
    new Promise((done) => {
      // The plaintext of an age file is shorter than the file, so a larger bucket never needs more room.
      const bound = Math.min(sizeBucket, blob.length);
      const plain = Buffer.alloc(bound);
      const stderr = Buffer.alloc(STDERR_BYTES);
      let at = 0;
      let errAt = 0;
      let cut: DecryptCode | null = null;
      const child = spawn(age.bin, ["-d", "-i", age.identity], { shell: false, env: { PATH: age.pluginDir }, stdio: ["pipe", "pipe", "pipe"] });
      const kill = (code: DecryptCode): void => {
        cut ??= code;
        child.kill("SIGKILL");
      };
      const timer = setTimeout(() => {
        kill("sealed-blob-decrypt-transient");
      }, options.timeoutMs ?? DECRYPT_TIMEOUT_MS);
      const onAbort = (): void => {
        kill("sealed-blob-decrypt-transient");
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (chunk: Buffer) => {
        if (cut === null && at + chunk.length <= bound) {
          chunk.copy(plain, at);
          at += chunk.length;
        } else kill("sealed-blob-decrypt-bound");
        chunk.fill(0);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        errAt += chunk.copy(stderr, errAt);
      });
      // A child that ends before it read the whole blob closes stdin; its exit code below decides, not the broken pipe.
      child.stdin.on("error", () => undefined);
      const finish = (result: DecryptResult): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        stderr.fill(0);
        if (!result.ok) plain.fill(0);
        done(result);
      };
      child.on("error", () => {
        finish({ ok: false, code: "sealed-blob-decrypt-transient" });
      });
      child.on("close", (exit) => {
        if (cut !== null) finish({ ok: false, code: cut });
        else if (exit === 0) finish({ ok: true, plain: plain.subarray(0, at) });
        else finish({ ok: false, code: LOCAL_TRANSIENT.test(stderr.subarray(0, errAt).toString("utf8")) ? "sealed-blob-decrypt-transient" : "sealed-blob-unwrap" });
      });
      if (signal?.aborted === true) onAbort();
      child.stdin.end(blob);
    });
}
