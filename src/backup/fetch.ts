import { createHash } from "node:crypto";
import { closeSync, createReadStream, createWriteStream, existsSync, fstatSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Config } from "../config/file.js";
import type { OpsStore } from "../db/ops-store.js";
import { ageFileLimit, decryptFile, isPlainSqlite, NotRegularFile, openRegular, Undecryptable, type KeyIdentity } from "../keys/age.js";
import type { KeyDirectory, LoadedIdentities } from "../keys/directory.js";
import { macPath, MAX_MAC_BYTES, validMacLines } from "../keys/mac.js";
import type { Check } from "./inspect.js";
import type { Runner } from "./runner.js";

export type BackupKind = Config["backup"]["kind"];

/** Where `backup.kind: copy` keeps a scope: `<directory>/scopes/<scope>.sqlite.age`, like the data dir. */
export function copyPath(directory: string, scope: string): string {
  return join(directory, "scopes", `${scope}.sqlite.age`);
}

/** Where `backup.kind: copy` keeps `ops.sqlite`. */
export function opsCopyPath(directory: string): string {
  return join(directory, "ops.sqlite.age");
}

/** The name a plaintext copy had before slice R5 (docs/redaction.md section 8). */
export function plaintextPath(agePath: string): string {
  return agePath.slice(0, -".age".length);
}

/** Every identity of an owner the journal has not discarded; a discarded file the CLI failed to delete stays unused. */
export function usableIdentities(keys: KeyDirectory, ops: Pick<OpsStore, "discardedKeyIds">, owner: string): Promise<LoadedIdentities> {
  return keys.load(owner, ops.discardedKeyIds(owner));
}

export interface Fetched {
  check: Check;
  /** The key that opened the copy; the age header names none. `null` without decryption. */
  keyId: string | null;
  /** The hash of the ciphertext that was opened, for `copy-current`. `null` without decryption. */
  sha256: string | null;
}

interface FetchInput {
  kind: BackupKind;
  directory: string | null;
  livePath: string;
  out: string;
  runner: Runner;
  identities: LoadedIdentities;
  maxPlainBytes: number;
}

export async function fileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path, { fd: openRegular(path) }), hash);
  return hash.digest("hex");
}

/** The text of a copy's `.mac`; `null` when there is none, it is no regular file or it is too large to be one. */
function macText(copy: string): string | null {
  const path = macPath(copy);
  if (!existsSync(path)) return null;
  let fd: number;
  try {
    fd = openRegular(path);
  } catch (error) {
    if (error instanceof NotRegularFile) return null;
    throw error;
  }
  try {
    return fstatSync(fd).size <= MAX_MAC_BYTES ? readFileSync(fd, "utf8") : null;
  } finally {
    closeSync(fd);
  }
}

/**
 * A file out of `backup.directory` into a private one (`wx`, 0600), so nothing reads the original by name again; at most
 * `limit + 1` bytes, whatever it grows to meanwhile. `false`: it is larger than `limit`. Throws `NotRegularFile`.
 */
export async function privateCopy(path: string, out: string, limit: number): Promise<boolean> {
  const fd = openRegular(path);
  if (fstatSync(fd).size > limit) {
    closeSync(fd);
    return false;
  }
  await pipeline(createReadStream(path, { fd, end: limit }), createWriteStream(out, { flags: "wx", mode: 0o600 }));
  return statSync(out).size <= limit;
}

/** The lines of a copy's `.mac` that prove it; what `backup run` keeps while it replaces the copy. */
export async function standingMacLines(copy: string, identities: readonly KeyIdentity[]): Promise<string[]> {
  const text = macText(copy);
  return text === null ? [] : validMacLines(copy, text, identities);
}

export type OpenedCopy = { ok: true; keyId: string; sha256: string } | { ok: false; code: "backup-too-large" | "copy-not-regular" | "copy-unauthenticated" | "copy-undecryptable" };

/**
 * Decrypts a copy into `out`, which must not exist and must lie in a private folder (docs/redaction.md
 * section 8). The ciphertext moves to a private file first, so what the MAC proves is what is decrypted;
 * nothing of an unproven file reaches the cipher.
 */
export async function decryptAuthenticated(copy: string, out: string, identities: readonly KeyIdentity[], maxPlainBytes: number): Promise<OpenedCopy> {
  const sealed = `${out}.sealed`;
  try {
    if (!(await privateCopy(copy, sealed, ageFileLimit(maxPlainBytes)))) return { ok: false, code: "backup-too-large" };
    const text = macText(copy);
    if (text === null) return { ok: false, code: "copy-unauthenticated" };
    if ((await validMacLines(sealed, text, identities)).length === 0) return { ok: false, code: "copy-unauthenticated" };
    const keyId = await decryptFile(sealed, out, identities);
    return { ok: true, keyId, sha256: await fileSha256(sealed) };
  } catch (error) {
    if (error instanceof Undecryptable) return { ok: false, code: "copy-undecryptable" };
    if (error instanceof NotRegularFile) return { ok: false, code: error.code };
    throw error;
  } finally {
    rmSync(sealed, { force: true });
  }
}

/** The newest copy against the hash `backup run` recorded; only that run writes to the target (docs/redaction.md section 8). */
export function copyCurrent(sha256: string, recorded: string): Check {
  return sha256 === recorded ? { check: "copy-current", ok: true } : { check: "copy-current", ok: false, detail: "copy-replaced: the newest copy is not the one backup run recorded" };
}

/**
 * Brings the newest backup of a scope into `out`, which must not exist. `copy` decrypts the file
 * (`wx`, 0600) after its `.mac` proved it; a plaintext copy is refused. `litestream` runs `litestream restore -o <out> <live path>`,
 * which finds the replica in Litestream's own config (`LITESTREAM_CONFIG` or `/etc/litestream.yml`).
 */
export function fetchBackup(input: FetchInput & { scope: string }): Promise<Fetched> {
  return fetchFile(input, input.directory === null ? null : copyPath(input.directory, input.scope));
}

/** The newest backup of `ops.sqlite` (`copy`: `<directory>/ops.sqlite.age`), like `fetchBackup`. */
export function fetchOpsBackup(input: FetchInput): Promise<Fetched> {
  return fetchFile(input, input.directory === null ? null : opsCopyPath(input.directory));
}

const refused = (detail: string): Fetched => ({ check: { check: "fetch-copy", ok: false, detail }, keyId: null, sha256: null });

async function fetchCopy(copy: string, input: FetchInput): Promise<Fetched> {
  if (!existsSync(copy)) return refused(existsSync(plaintextPath(copy)) ? "copy-not-encrypted" : `no copy at ${copy}`);
  try {
    if (isPlainSqlite(copy)) return refused("copy-not-encrypted");
  } catch (error) {
    if (error instanceof NotRegularFile) return refused(error.code);
    throw error;
  }
  if (!input.identities.ok) return refused(input.identities.code === "key-missing" ? "key-missing" : input.identities.detail);
  const opened = await decryptAuthenticated(copy, input.out, input.identities.identities, input.maxPlainBytes);
  if (!opened.ok) return refused(opened.code);
  return { check: { check: "fetch-copy", ok: true, detail: copy }, keyId: opened.keyId, sha256: opened.sha256 };
}

async function fetchFile(input: FetchInput, copy: string | null): Promise<Fetched> {
  if (input.kind === "copy") {
    if (copy === null) return refused("backup.directory is not configured");
    return fetchCopy(copy, input);
  }
  const result = input.runner("litestream", ["restore", "-o", input.out, input.livePath]);
  if (result.status !== 0) {
    const reason = result.stderr.trim().split("\n").at(-1) ?? "";
    return { check: { check: "fetch-litestream", ok: false, detail: `exit ${String(result.status)}${reason === "" ? "" : `: ${reason}`}` }, keyId: null, sha256: null };
  }
  if (!existsSync(input.out)) return { check: { check: "fetch-litestream", ok: false, detail: "litestream exited 0 without writing the file" }, keyId: null, sha256: null };
  return { check: { check: "fetch-litestream", ok: true }, keyId: null, sha256: null };
}
