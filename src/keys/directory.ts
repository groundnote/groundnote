import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { describeIdentity, Undecryptable, type KeyIdentity } from "./age.js";

/** The owner name of the keys for `ops.sqlite` copies (docs/redaction.md section 7). */
export const INSTANCE_KEY = "@instance";

const KEY_FILE = /^(k[0-9a-f]{12})\.key$/;
const IDENTITY_LINE = /^AGE-SECRET-KEY-1[0-9A-Z]+\n?$/;
export const FILE_MODES = [0o600, 0o400];
export const DIRECTORY_MODES = [0o700, 0o500];

/** Identities of one owner, or the code a path that needs them fails with. Details name paths, never key material. */
export type LoadedIdentities = { ok: true; identities: KeyIdentity[] } | { ok: false; code: "key-missing" | "key-unreadable"; detail: string };

export class KeyFileRefused extends Error {}

export function errno(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

export function checkOwnerAndMode(path: string, modes: readonly number[], kind: "directory" | "file"): void {
  const stat = statSync(path);
  if (kind === "directory" ? !stat.isDirectory() : !stat.isFile()) throw new KeyFileRefused(`${path} is not a ${kind}`);
  if (stat.uid !== process.getuid?.()) throw new KeyFileRefused(`${path} is not owned by the service user`);
  const mode = stat.mode & 0o777;
  if (!modes.includes(mode)) throw new KeyFileRefused(`${path} has mode ${mode.toString(8)}`);
}

/**
 * `GROUNDNOTE_KEY_DIR` (docs/redaction.md section 9): `instance/<key-id>.key`,
 * `scopes/<scope>/<key-id>.key`. The service only reads here; the CLI writes through `writeIdentity`.
 */
export class KeyDirectory {
  constructor(readonly root: string | undefined) {}

  get configured(): boolean {
    return this.root !== undefined;
  }

  private ownerDirectory(root: string, owner: string): string {
    return owner === INSTANCE_KEY ? join(root, "instance") : join(root, "scopes", owner);
  }

  /** Every identity of an owner except `discarded`; a file with wrong rights fails the whole owner. */
  async load(owner: string, discarded: ReadonlySet<string> = new Set()): Promise<LoadedIdentities> {
    if (this.root === undefined) return { ok: false, code: "key-missing", detail: "key-missing: GROUNDNOTE_KEY_DIR is not set" };
    try {
      return { ok: true, identities: await this.read(this.root, owner, discarded) };
    } catch (error) {
      if (!(error instanceof KeyFileRefused || errno(error) !== undefined)) throw error;
      const reason = error instanceof KeyFileRefused ? error.message : errno(error) ?? "";
      return { ok: false, code: "key-unreadable", detail: `key-unreadable: ${reason}` };
    }
  }

  private async read(root: string, owner: string, discarded: ReadonlySet<string>): Promise<KeyIdentity[]> {
    checkOwnerAndMode(root, DIRECTORY_MODES, "directory");
    const directory = this.ownerDirectory(root, owner);
    const parents = owner === INSTANCE_KEY ? [directory] : [join(root, "scopes"), directory];
    const names: string[] = [];
    try {
      for (const parent of parents) checkOwnerAndMode(parent, DIRECTORY_MODES, "directory");
      names.push(...readdirSync(directory));
    } catch (error) {
      if (errno(error) === "ENOENT") return [];
      throw error;
    }
    const identities: KeyIdentity[] = [];
    for (const name of names.sort()) {
      const keyId = KEY_FILE.exec(name)?.[1];
      if (keyId === undefined || discarded.has(keyId)) continue;
      const path = join(directory, name);
      checkOwnerAndMode(path, FILE_MODES, "file");
      identities.push(await parseIdentityFile(path, keyId));
    }
    return identities;
  }

  /** Whether the identity file of a key exists (`key list`); says nothing about its content. */
  present(owner: string, keyId: string): boolean {
    if (this.root === undefined) return false;
    try {
      return statSync(join(this.ownerDirectory(this.root, owner), `${keyId}.key`)).isFile();
    } catch (error) {
      if (errno(error) === "ENOENT") return false;
      throw error;
    }
  }

  /** The directory of an owner's key files, for the CLI that writes and removes them. */
  directoryOf(owner: string): string {
    if (this.root === undefined) throw new Error("GROUNDNOTE_KEY_DIR is not set");
    return this.ownerDirectory(this.root, owner);
  }
}

async function parseIdentityFile(path: string, keyId: string): Promise<KeyIdentity> {
  const text = readFileSync(path, "utf8");
  if (!IDENTITY_LINE.test(text)) throw new KeyFileRefused(`${path} does not hold one age identity`);
  let identity: KeyIdentity;
  try {
    identity = await describeIdentity(text.trim());
  } catch (error) {
    if (error instanceof Undecryptable) throw new KeyFileRefused(`${path} does not hold one age identity`);
    throw error;
  }
  if (identity.keyId !== keyId) throw new KeyFileRefused(`${path} belongs to another key id`);
  return identity;
}

export function ensurePrivateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  checkOwnerAndMode(path, [0o700], "directory");
}

/** The CLI's half of `key create` and `key rotate`: writes the file (`O_EXCL`, 0600) before the service hears of it. */
export function writeIdentity(keys: KeyDirectory, owner: string, identity: KeyIdentity): string {
  if (keys.root === undefined) throw new Error("GROUNDNOTE_KEY_DIR is not set");
  ensurePrivateDirectory(keys.root);
  if (owner !== INSTANCE_KEY) ensurePrivateDirectory(join(keys.root, "scopes"));
  const directory = keys.directoryOf(owner);
  ensurePrivateDirectory(directory);
  const path = join(directory, `${identity.keyId}.key`);
  const fd = openSync(path, "wx", 0o600);
  try {
    writeSync(fd, `${identity.identity}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(path, 0o600);
  return path;
}

/** The CLI's half of `key discard`, and the undo of a registration the service refused. */
export function removeIdentity(keys: KeyDirectory, owner: string, keyId: string): void {
  rmSync(join(keys.directoryOf(owner), `${keyId}.key`), { force: true });
}
