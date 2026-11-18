import { spawn } from "node:child_process";
import { AGE_HEADER_ALLOWANCE, agePayloadLength } from "../sealed/blob-structure.js";
import { DECRYPT_TIMEOUT_MS, type TrustedAge } from "./decrypt.js";

/**
 * The encrypt port of the always-on holder's re-seal (docs/architecture.md §16.14 4j, §16.19 4j-3), beside the decrypt
 * port of 4e-2: `age` encrypts a plaintext to the recipients of the holder's own pinned set. The plaintext goes in
 * through stdin and the age file comes out through stdout: no `-o`, no input file, no temporary file. The test adapter
 * lies under `test/holder/`, since AT-S3 keeps `src/keys/**` out of the holder's import closure.
 */

/** Any failure of the encryption: it says nothing about the blob, so it is never a finding. */
export type EncryptCode = "sealed-reseal-encrypt";
export type EncryptResult = { ok: true; blob: Buffer } | { ok: false; code: EncryptCode };
/** Encrypts `plain` to `recipients` (`age1…`, `age1tag1…`); `signal` ends the child. */
export type EncryptPort = (plain: Uint8Array, recipients: readonly string[], signal?: AbortSignal) => Promise<EncryptResult>;

/** The time one encryption may take, as one decryption (4e-2). */
export const ENCRYPT_TIMEOUT_MS = DECRYPT_TIMEOUT_MS;

/** The longest age file of a plaintext of `plain` bytes: its payload and the header allowance of a client blob (16.13 3e). */
export function encryptedLimit(plain: number): number {
  return AGE_HEADER_ALLOWANCE + agePayloadLength(plain);
}

/**
 * The production port: `age -e -r <recipient>…`, the plaintext on stdin, the age file from stdout into one buffer of at
 * most `encryptedLimit` bytes. The child's environment is exactly `PATH`, the plugin's directory, as for the decryption.
 * Past the bound, past `timeoutMs`, when `signal` aborts, when it cannot start or exits other than 0 it is
 * `sealed-reseal-encrypt`. The recipients come from a signed set, whose schema admits only bech32 `age1…`, so none
 * reads as an option.
 */
export function ageEncrypter(age: Pick<TrustedAge, "bin" | "pluginDir">, options: { timeoutMs?: number } = {}): EncryptPort {
  return (plain, recipients, signal) =>
    new Promise((done) => {
      const bound = encryptedLimit(plain.length);
      const out = Buffer.alloc(bound);
      let at = 0;
      let cut = false;
      const args = ["-e", ...recipients.flatMap((recipient) => ["-r", recipient])];
      const child = spawn(age.bin, args, { shell: false, env: { PATH: age.pluginDir }, stdio: ["pipe", "pipe", "ignore"] });
      const kill = (): void => {
        cut = true;
        child.kill("SIGKILL");
      };
      const timer = setTimeout(kill, options.timeoutMs ?? ENCRYPT_TIMEOUT_MS);
      signal?.addEventListener("abort", kill, { once: true });
      child.stdout.on("data", (chunk: Buffer) => {
        if (!cut && at + chunk.length <= bound) {
          chunk.copy(out, at);
          at += chunk.length;
        } else kill();
      });
      // A child that ends before it read the whole plaintext closes stdin; its exit code below decides.
      child.stdin.on("error", () => undefined);
      const finish = (result: EncryptResult): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", kill);
        done(result);
      };
      child.on("error", () => {
        finish({ ok: false, code: "sealed-reseal-encrypt" });
      });
      child.on("close", (exit) => {
        if (!cut && exit === 0 && at > 0) finish({ ok: true, blob: out.subarray(0, at) });
        else finish({ ok: false, code: "sealed-reseal-encrypt" });
      });
      if (signal?.aborted === true) kill();
      child.stdin.end(plain);
    });
}
