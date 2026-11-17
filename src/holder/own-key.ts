import { NotRegularFile, readRegularBounded } from "../sealed/bounded-read.js";
import { SshPublicKey } from "../sealed/statements.js";
import { HolderError, type HolderConfig } from "./config.js";

/**
 * The public half of the holder's own `auth_key` for the integrity gate (docs/architecture.md §16.16, 4f-1e-2b-2 point 1):
 * no key of a manifest's signers may be it. A path ending in `.pub` is read as it is, any other as `<auth_key>.pub`, so
 * the private key file is never opened (decided by the orchestrator, 2026-11-17), not even through a symlink: only a
 * regular file reached without one is read, and a FIFO is refused without waiting (S2). The line is one OpenSSH public key,
 * its comment dropped; a refusal names the path, never the content.
 */

/** An OpenSSH public key line with a long comment is well under this. */
export const MAX_PUBLIC_KEY_BYTES = 4096;

export function ownPublicKeyPath(authKey: string): string {
  return authKey.endsWith(".pub") ? authKey : `${authKey}.pub`;
}

export function ownAuthKey(config: Pick<HolderConfig, "auth_key">): SshPublicKey {
  const path = ownPublicKeyPath(config.auth_key);
  let bytes: Buffer | null;
  try {
    bytes = readRegularBounded(path, MAX_PUBLIC_KEY_BYTES);
  } catch (error) {
    if (error instanceof NotRegularFile) throw new HolderError("sealed-holder-config-invalid", `the public key of auth_key, ${error.message}`);
    throw new HolderError("sealed-holder-config-invalid", `the public key of auth_key, ${path}, cannot be read`);
  }
  const lines = bytes === null ? [] : bytes.toString("utf8").split("\n").filter((line) => line.trim() !== "");
  const [type, base64] = lines.length === 1 ? (lines[0]?.trim().split(" ") ?? []) : [];
  const key = SshPublicKey.safeParse(`${type ?? ""} ${base64 ?? ""}`);
  if (!key.success) throw new HolderError("sealed-holder-config-invalid", `${path} holds no single OpenSSH public key of auth_key`);
  return key.data;
}
