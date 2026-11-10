import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { SealedNamespace, SshFingerprint, SshPublicKey } from "./statements.js";

/**
 * SSH signatures of signers and holders (docs/architecture.md §16.5, D420): checked by `ssh-keygen -Y verify`, spawned
 * by absolute path without a shell, with `allowed_signers` as a 0600 file in a tmpdir of its own that goes afterwards.
 */

export type SshSignatureCode = "sealed-signature-malformed" | "sealed-not-a-signer" | "sealed-signature-invalid";
export type SshSignatureResult = { ok: true; fingerprint: SshFingerprint; key: SshPublicKey } | { ok: false; code: SshSignatureCode };

const ARMOR = /^-----BEGIN SSH SIGNATURE-----\n([A-Za-z0-9+/=\n]+)\n-----END SSH SIGNATURE-----\n?$/;
const MAGIC = Buffer.from("SSHSIG", "ascii");
/** `ssh-keygen -Y verify` answers in milliseconds; a hang is a broken tool, not a slow signature. */
const VERIFY_TIMEOUT_MS = 10_000;

function keyBlob(key: SshPublicKey): Buffer {
  return Buffer.from(key.slice(key.indexOf(" ") + 1), "base64");
}

/** The fingerprint `ssh-keygen -lf` prints for `key`. */
export function sshFingerprint(key: SshPublicKey): SshFingerprint {
  return `SHA256:${createHash("sha256").update(keyBlob(key)).digest("base64").replace(/=+$/, "")}`;
}

/** The public key blob a `-----BEGIN SSH SIGNATURE-----` block names (PROTOCOL.sshsig), or null if it is no such block. */
function signatureKeyBlob(signature: string): Buffer | null {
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
 * The absolute path of `ssh-keygen`: the configured one, or the first executable on `PATH`, looked up once at start.
 * Throws when there is none, because no sealed statement can be checked without it.
 */
export function resolveSshKeygen(configured: string | undefined, path: string | undefined): string {
  const candidates = configured === undefined ? (path ?? "").split(delimiter).filter(isAbsolute).map((dir) => join(dir, "ssh-keygen")) : [configured];
  for (const candidate of candidates) {
    if (!isAbsolute(candidate)) break;
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      continue;
    }
  }
  throw new Error("sealed-ssh-keygen-missing: no executable ssh-keygen at an absolute path");
}

function runVerify(keygen: string, args: readonly string[], message: Uint8Array): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(keygen, args, { shell: false, stdio: ["pipe", "ignore", "ignore"], timeout: VERIFY_TIMEOUT_MS });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve(code ?? -1);
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(message);
  });
}

/**
 * Checks `signature` over `message` under `namespace` against `signers`. The signer is picked by the key the signature
 * names, so `ssh-keygen` checks against that one key and the fingerprint is never read from its output.
 */
export async function verifySshSignature(input: {
  keygen: string;
  namespace: SealedNamespace;
  message: Uint8Array;
  signature: string;
  signers: readonly SshPublicKey[];
}): Promise<SshSignatureResult> {
  const blob = signatureKeyBlob(input.signature);
  if (blob === null) return { ok: false, code: "sealed-signature-malformed" };
  const key = input.signers.find((signer) => keyBlob(signer).equals(blob));
  if (key === undefined) return { ok: false, code: "sealed-not-a-signer" };
  const dir = mkdtempSync(join(tmpdir(), "groundnote-sshsig-"));
  try {
    const allowed = join(dir, "allowed_signers");
    const sig = join(dir, "message.sig");
    writeFileSync(allowed, `signer namespaces="${input.namespace}" ${key}\n`, { mode: 0o600, flag: "wx" });
    writeFileSync(sig, input.signature, { mode: 0o600, flag: "wx" });
    const code = await runVerify(input.keygen, ["-Y", "verify", "-f", allowed, "-I", "signer", "-n", input.namespace, "-s", sig], input.message);
    if (code !== 0) return { ok: false, code: "sealed-signature-invalid" };
    return { ok: true, fingerprint: sshFingerprint(key), key };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
