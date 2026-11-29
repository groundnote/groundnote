import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { SealedNamespace, SshFingerprint, SshPublicKey } from "./statements.js";
import { sshKeyBlob } from "./statements.js";

/**
 * SSH signatures of signers and holders (docs/architecture.md §16.5, D420): checked by `ssh-keygen -Y verify`, spawned
 * by absolute path without a shell, with `allowed_signers` as a 0600 file in a tmpdir of its own that goes afterwards.
 */

export type SshSignatureCode = "sealed-signature-malformed" | "sealed-not-a-signer" | "sealed-signature-invalid";
/**
 * `timeout`: `ssh-keygen` was killed after `VERIFY_TIMEOUT_MS` and gave no verdict. Every caller refuses it as the invalid
 * signature it was before; the holder's integrity check alone answers it as a transport error (16.16, 4f-1e-2b-1 point 8).
 */
export interface SignatureTimeout {
  ok: false;
  code: "sealed-signature-invalid";
  timeout: true;
}
/**
 * `interrupted`: `ssh-keygen` ended by a signal these timers did not send, so it gave no verdict either. Callers that
 * know only `timeout` refuse it as an invalid signature, as before; the holder's `verifyBySshKeygen` answers it as no
 * verdict (S4 of the 4i-2 review), so a revocation is never left out for it.
 */
export interface SignatureInterrupted {
  ok: false;
  code: "sealed-signature-invalid";
  interrupted: true;
}
export type SshSignatureResult = { ok: true; fingerprint: SshFingerprint; key: SshPublicKey } | { ok: false; code: SshSignatureCode } | SignatureTimeout | SignatureInterrupted;

/**
 * The holder's proof of possession of its `auth_key` at enrollment (D425). Not a statement of `SEALED_STATEMENTS`: it is
 * signed with the `auth_key`, which authenticates the channel only, and nothing a holder states is checked with it.
 */
export const SEALED_ENROLL_NAMESPACE = "groundnote-sealed-enroll";
/**
 * A message of the key-holder channel (16.14 4d-1), signed with the `auth_key` like the enrollment but under a
 * namespace of its own, so neither signature passes as the other (D425 S3). Not a statement of `SEALED_STATEMENTS`.
 */
export const SEALED_CHANNEL_NAMESPACE = "groundnote-sealed-channel";
export type SshNamespace = SealedNamespace | typeof SEALED_ENROLL_NAMESPACE | typeof SEALED_CHANNEL_NAMESPACE;

const ARMOR = /^-----BEGIN SSH SIGNATURE-----\n([A-Za-z0-9+/=\n]+)\n-----END SSH SIGNATURE-----\n?$/;
const MAGIC = Buffer.from("SSHSIG", "ascii");
/** `ssh-keygen -Y verify` answers in milliseconds; a hang is a broken tool, not a slow signature. */
const VERIFY_TIMEOUT_MS = 10_000;
/** After SIGTERM at the timeout, SIGKILL for a child that does not end within this span (S3 of the review of 4f-1e-2b-1). */
const VERIFY_KILL_GRACE_MS = 2_000;

/** The fingerprint `ssh-keygen -lf` prints for `key`. */
export function sshFingerprint(key: SshPublicKey): SshFingerprint {
  return `SHA256:${createHash("sha256").update(sshKeyBlob(key)).digest("base64").replace(/=+$/, "")}`;
}

/** The public key blob a `-----BEGIN SSH SIGNATURE-----` block names (PROTOCOL.sshsig), or null if it is no such block. */
export function signatureKeyBlob(signature: string): Buffer | null {
  const body = ARMOR.exec(signature)?.[1];
  if (body === undefined) return null;
  const raw = Buffer.from(body.replace(/\n/g, ""), "base64");
  if (raw.length < MAGIC.length + 8 || !raw.subarray(0, MAGIC.length).equals(MAGIC)) return null;
  if (raw.readUInt32BE(MAGIC.length) !== 1) return null;
  const length = raw.readUInt32BE(MAGIC.length + 4);
  const start = MAGIC.length + 8;
  if (length === 0 || start + length > raw.length) return null;
  return raw.subarray(start, start + length);
}

/**
 * Where Debian's `openssh-client` puts it in the image, and where macOS keeps it too. The host uses only this path
 * (D420): a configurable one would let whoever can swap the file there decide which signature is good (D421).
 */
export const IMAGE_SSH_KEYGEN = "/usr/bin/ssh-keygen";

/**
 * Checks the one absolute path of `ssh-keygen` a party uses, once at start. No `PATH` lookup: a directory earlier on
 * `PATH` would decide which program says "good signature" (D420). Throws when the path is relative or no executable
 * file, because no sealed statement can be checked without it.
 */
export function resolveSshKeygen(configured: string): string {
  if (!isAbsolute(configured)) throw new Error("sealed-ssh-keygen-missing: the path of ssh-keygen must be absolute");
  try {
    accessSync(configured, constants.X_OK);
    if (statSync(configured).isFile()) return configured;
  } catch {
    // reported below with the same code as a directory
  }
  throw new Error("sealed-ssh-keygen-missing: no executable ssh-keygen at the configured path");
}

function runVerify(keygen: string, args: readonly string[], message: Uint8Array): Promise<{ code: number; timedOut: boolean; interrupted: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(keygen, args, { shell: false, stdio: ["pipe", "ignore", "ignore"] });
    // Own timers rather than spawn's `timeout`: a timeout is only an end by a signal these timers sent (R5/S2), never an
    // exit code after it nor a signal from elsewhere.
    const sent = new Set<NodeJS.Signals>();
    const kill = (signal: NodeJS.Signals): void => {
      sent.add(signal);
      child.kill(signal);
    };
    let hard: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      kill("SIGTERM");
      hard = setTimeout(() => {
        kill("SIGKILL");
      }, VERIFY_KILL_GRACE_MS);
    }, VERIFY_TIMEOUT_MS);
    const clear = (): void => {
      clearTimeout(timer);
      clearTimeout(hard);
    };
    child.on("error", (error) => {
      clear();
      reject(error);
    });
    child.on("close", (code, signal) => {
      clear();
      resolve({ code: code ?? -1, timedOut: code === null && signal !== null && sent.has(signal), interrupted: code === null && signal !== null && !sent.has(signal) });
    });
    // ssh-keygen may exit before it read the whole message (a malformed signature file), which closes the pipe: that is
    // EPIPE and the exit code says why. Any other write error is a broken spawn and must not pass as an answer.
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.stdin.end(message);
  });
}

/**
 * Checks `signature` over `message` under `namespace` against `signers`. The signer is picked by the key the signature
 * names, so `ssh-keygen` checks against that one key and the fingerprint is never read from its output.
 */
export async function verifySshSignature(input: {
  keygen: string;
  namespace: SshNamespace;
  message: Uint8Array;
  signature: string;
  signers: readonly SshPublicKey[];
}): Promise<SshSignatureResult> {
  const blob = signatureKeyBlob(input.signature);
  if (blob === null) return { ok: false, code: "sealed-signature-malformed" };
  const key = input.signers.find((signer) => sshKeyBlob(signer).equals(blob));
  if (key === undefined) return { ok: false, code: "sealed-not-a-signer" };
  const dir = mkdtempSync(join(tmpdir(), "groundnote-sshsig-"));
  try {
    const allowed = join(dir, "allowed_signers");
    const sig = join(dir, "message.sig");
    writeFileSync(allowed, `signer namespaces="${input.namespace}" ${key}\n`, { mode: 0o600, flag: "wx" });
    writeFileSync(sig, input.signature, { mode: 0o600, flag: "wx" });
    const { code, timedOut, interrupted } = await runVerify(input.keygen, ["-Y", "verify", "-f", allowed, "-I", "signer", "-n", input.namespace, "-s", sig], input.message);
    if (timedOut) return { ok: false, code: "sealed-signature-invalid", timeout: true };
    if (interrupted) return { ok: false, code: "sealed-signature-invalid", interrupted: true };
    if (code !== 0) return { ok: false, code: "sealed-signature-invalid" };
    return { ok: true, fingerprint: sshFingerprint(key), key };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Why `ssh-keygen -Y sign` gave no signature: not started, or its exit code and its stderr (shown made visible). */
export type SshSignResult = { ok: true; signature: string } | { ok: false; started: false } | { ok: false; started: true; exit: number | null; stderr: string };

/**
 * `ssh-keygen -Y sign` over `bytes` from stdin with `keyFile` (what `-f` takes: a key file, or the `.pub` of a key in
 * the agent at `SSH_AUTH_SOCK`); the armored signature from stdout. The child gets only `HOME` and `SSH_AUTH_SOCK`.
 * Shared by the signer tool (4c) and the holder's channel messages (16.14 4d-2).
 */
export function sshSign(input: { keygen: string; keyFile: string; namespace: SshNamespace; bytes: Uint8Array; env: { HOME: string; SSH_AUTH_SOCK?: string }; timeoutMs: number }): Promise<SshSignResult> {
  return new Promise((done) => {
    const child = spawn(input.keygen, ["-Y", "sign", "-q", "-f", input.keyFile, "-n", input.namespace], { shell: false, stdio: ["pipe", "pipe", "pipe"], timeout: input.timeoutMs, env: input.env });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let unsent = false;
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", () => {
      done({ ok: false, started: false });
    });
    child.on("close", (exit) => {
      if (exit === 0 && !unsent) done({ ok: true, signature: Buffer.concat(out).toString("utf8") });
      else done({ ok: false, started: true, exit, stderr: Buffer.concat(err).toString("utf8").trim() });
    });
    // ssh-keygen may exit before it read the bytes (a key it refuses), which closes the pipe: EPIPE, and the exit code
    // and stderr say why. Whatever the write error, the bytes did not all reach it, so not even exit 0 is a signature
    // over them.
    child.stdin.on("error", () => {
      unsent = true;
    });
    child.stdin.end(input.bytes);
  });
}
