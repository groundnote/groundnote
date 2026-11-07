import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { OpsStore } from "../../src/db/ops-store.js";
import { decryptFile, encryptFile, generateKey, type KeyIdentity } from "../../src/keys/age.js";
import { INSTANCE_KEY, KeyDirectory, writeIdentity } from "../../src/keys/directory.js";
import { macLine, macPath } from "../../src/keys/mac.js";
import { tempDir } from "./db.js";

/** A private key directory of its own, outside the data dir, as `GROUNDNOTE_KEY_DIR` must be. */
export function keyDirectory(): KeyDirectory {
  const root = realpathSync(tempDir("groundnote-keys-"));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return new KeyDirectory(root);
}

export async function addKey(keys: KeyDirectory, owner: string): Promise<KeyIdentity> {
  const key = await generateKey();
  writeIdentity(keys, owner, key);
  return key;
}

/** A key directory with a registered key for the instance and each scope, as `groundnote key create` leaves it. */
export async function keyedDirectory(ops: OpsStore, scopes: readonly string[] = ["acme", "beta"]): Promise<KeyDirectory> {
  const keys = keyDirectory();
  await registerKeys(keys, ops, [INSTANCE_KEY, ...scopes]);
  return keys;
}

/** The directory that holds the identities of a store's keys: `seal` needs the identity for the `.mac`. */
const directories = new WeakMap<OpsStore, KeyDirectory>();

export async function registerKeys(keys: KeyDirectory, ops: OpsStore, owners: readonly string[]): Promise<void> {
  directories.set(ops, keys);
  for (const owner of owners) {
    const key = await addKey(keys, owner);
    ops.createKey({ scope: owner, keyId: key.keyId, recipient: key.recipient });
  }
}

/** The `.mac` a host with the owner's current identity writes for a copy. */
export async function signCopy(sealed: string, ops: OpsStore, owner: string): Promise<void> {
  const key = ops.currentKey(owner);
  const loaded = await directories.get(ops)?.load(owner);
  const identity = loaded?.ok === true ? loaded.identities.find((candidate) => candidate.keyId === key?.keyId) : undefined;
  if (identity === undefined) throw new Error(`no identity for ${owner}`);
  writeFileSync(macPath(sealed), `${await macLine(sealed, identity)}\n`, { mode: 0o600 });
}

/** Encrypts a copy that a test placed in plaintext to the owner's current key, proves it and removes the plaintext. */
export async function seal(plain: string, ops: OpsStore, owner: string): Promise<string> {
  const key = ops.currentKey(owner);
  if (key === undefined) throw new Error(`no key for ${owner}`);
  const sealed = `${plain}.age`;
  rmSync(sealed, { force: true });
  await encryptFile(plain, sealed, key.recipient);
  await signCopy(sealed, ops, owner);
  rmSync(plain);
  return sealed;
}

/** The decrypted form of a copy, for looking inside it. */
export async function unseal(sealed: string, keys: KeyDirectory, owner: string): Promise<string> {
  const loaded = await keys.load(owner);
  if (!loaded.ok) throw new Error(loaded.detail);
  const plain = join(tempDir("groundnote-unsealed-"), basename(sealed).replace(/\.age$/, ""));
  await decryptFile(sealed, plain, loaded.identities);
  return plain;
}
