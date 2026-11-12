import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import type { Failure, PinnedChains, PinnedEpoch, VerifiedEpoch } from "./chain.js";
import { baseOf, canonicalJson, chainFork, epochSha256 } from "./chain.js";
import { RecipientSet, Sha256 } from "./statements.js";

/**
 * The pin store on the operator's machine (architecture.md §16.5, D424): per instance, scope and tier one file of JSON
 * lines `{tier, epoch, sha256, set}`, every pinned epoch in order, the last one the pin. Directories 0700, files 0600,
 * all owned by the own user; a pin is written as a new file and renamed over the old one, under a lock file, so a crash
 * or a second run never leaves half a line or loses one. Only a `VerifiedEpoch` is pinned, and never one that forks.
 * `remotes.json` in the root binds every `--remote` target to the instance it was first pinned for.
 */

export type Tier = RecipientSet["tier"];
export type PinStoreCode = "sealed-pin-store-permissions" | "sealed-pin-store-corrupt" | "sealed-pin-store-busy";

export class PinStoreError extends Error {
  constructor(
    readonly code: PinStoreCode,
    /** The message without the code, for a CLI that prints `code: detail` itself. */
    readonly detail: string,
  ) {
    super(`${code}: ${detail}`);
  }
}

const PinLine = z.object({ tier: z.enum(["strict", "standard"]), epoch: z.number().int().min(1), sha256: Sha256, set: RecipientSet }).strict();

export interface PinStore {
  /** The directory of this instance and scope. */
  readonly dir: string;
  /** The last pinned epoch per chain. */
  pinned(): PinnedChains;
  /** Every pinned epoch of a chain, oldest first. */
  history(tier: Tier): PinnedEpoch[];
  /** Appends `epoch` as the new pin; refuses a fork against any pinned epoch and an epoch that does not build on the pin. */
  pin(epoch: VerifiedEpoch): { ok: true } | Failure<"sealed-chain-fork" | "sealed-epoch-not-next">;
}

function ownUid(): number {
  return process.getuid?.() ?? -1;
}

/** A directory or file of the store: no symlink, the own user's, nothing for group or others. */
export function checkPrivate(path: string, kind: "dir" | "file"): void {
  const stat = lstatSync(path);
  const right = kind === "dir" ? stat.isDirectory() : stat.isFile();
  if (!right) throw new PinStoreError("sealed-pin-store-permissions", `${path} is no ${kind === "dir" ? "directory" : "regular file"}`);
  if (stat.uid !== ownUid()) throw new PinStoreError("sealed-pin-store-permissions", `${path} is owned by another user`);
  if ((stat.mode & 0o077) !== 0) throw new PinStoreError("sealed-pin-store-permissions", `${path} is open to group or others (chmod ${kind === "dir" ? "700" : "600"})`);
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

function parseLines(path: string, tier: Tier, text: string): PinnedEpoch[] {
  const lines = text.split("\n");
  if (lines.pop() !== "") throw new PinStoreError("sealed-pin-store-corrupt", `${path} does not end with a newline`);
  const pins: PinnedEpoch[] = [];
  for (const line of lines) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new PinStoreError("sealed-pin-store-corrupt", `${path} holds a line that is not JSON`);
    }
    const parsed = PinLine.safeParse(value);
    const pin = parsed.success ? parsed.data : null;
    const last = pins.at(-1);
    if (pin?.tier !== tier || pin.set.tier !== tier || pin.set.epoch !== pin.epoch || epochSha256(canonicalJson(pin.set)) !== pin.sha256 || baseOf(pin.set) !== (last?.set.epoch ?? 0)) {
      throw new PinStoreError("sealed-pin-store-corrupt", `${path} holds a pin that does not follow from the one before it`);
    }
    pins.push({ set: pin.set, sha256: pin.sha256 });
  }
  return pins;
}

function readPins(dir: string, tier: Tier): PinnedEpoch[] {
  const path = join(dir, `${tier}.jsonl`);
  if (!exists(path)) return [];
  checkPrivate(path, "file");
  return parseLines(path, tier, readFileSync(path, "utf8"));
}

export function writeAtomically(dir: string, name: string, content: string): void {
  const tmp = join(dir, `.${name}.${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, join(dir, name));
  const dirFd = openSync(dir, "r");
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

export function withLock<T>(dir: string, name: string, run: () => T): T {
  const lock = join(dir, `${name}.lock`);
  let fd: number;
  try {
    fd = openSync(lock, "wx", 0o600);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new PinStoreError("sealed-pin-store-busy", `${lock} exists: another run holds it, or one crashed (then remove the file)`);
    }
    throw error;
  }
  try {
    return run();
  } finally {
    closeSync(fd);
    rmSync(lock, { force: true });
  }
}

/**
 * Opens the pins of `instance` and `scope` under `root`. With `create` the directories are made (0700); without it a
 * missing directory reads as nothing pinned and `pin` throws, for `sealed chain verify`, which writes nothing.
 */
export function openPinStore(input: { root: string; instance: string; scope: string; create: boolean }): PinStore {
  const dir = join(input.root, input.instance, input.scope);
  const levels = [input.root, join(input.root, input.instance), dir];
  if (input.create) {
    for (const level of levels) mkdirSync(level, { recursive: true, mode: 0o700 });
  }
  const present = exists(dir);
  if (present) for (const level of levels) checkPrivate(level, "dir");
  const history = (tier: Tier): PinnedEpoch[] => (present ? readPins(dir, tier) : []);
  return {
    dir,
    history,
    pinned() {
      const strict = history("strict").at(-1);
      const standard = history("standard").at(-1);
      return {
        ...(strict?.set.tier === "strict" ? { strict: { set: strict.set, sha256: strict.sha256 } } : {}),
        ...(standard?.set.tier === "standard" ? { standard: { set: standard.set, sha256: standard.sha256 } } : {}),
      };
    },
    pin(epoch) {
      if (!input.create) throw new Error("sealed: a pin store opened without create is read-only");
      const tier = epoch.set.tier;
      return withLock(dir, tier, () => {
        const pins = readPins(dir, tier);
        if (pins.some((pin) => chainFork(pin, epoch.set, epoch.setSha256))) return { ok: false, code: "sealed-chain-fork" };
        if (baseOf(epoch.set) !== (pins.at(-1)?.set.epoch ?? 0)) return { ok: false, code: "sealed-epoch-not-next" };
        const line = JSON.stringify({ tier, epoch: epoch.set.epoch, sha256: epoch.setSha256, set: epoch.set });
        writeAtomically(dir, `${tier}.jsonl`, `${pins.map((pin) => `${JSON.stringify({ tier, epoch: pin.set.epoch, sha256: pin.sha256, set: pin.set })}\n`).join("")}${line}\n`);
        return { ok: true };
      });
    },
  };
}

const REMOTES = "remotes.json";
/** A list, not an object keyed by remote: a target like `__proto__` is a valid host name. */
const RemoteFile = z.object({ v: z.literal(1), remotes: z.array(z.object({ remote: z.string().min(1), instance: ScopeName }).strict()) }).strict();
type RemoteFile = z.infer<typeof RemoteFile>;

function readRemotes(root: string): RemoteFile["remotes"] {
  const path = join(root, REMOTES);
  if (!exists(path)) return [];
  checkPrivate(path, "file");
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new PinStoreError("sealed-pin-store-corrupt", `${path} is not JSON`);
  }
  const parsed = RemoteFile.safeParse(value);
  if (!parsed.success) throw new PinStoreError("sealed-pin-store-corrupt", `${path} is no remote list`);
  return parsed.data.remotes;
}

/**
 * The instance `remote` was first pinned for (architecture.md §16.5, D424), from `remotes.json` in the pin root (0600);
 * undefined while the remote is unknown or the root does not exist yet.
 */
export function rememberedInstance(root: string, remote: string): string | undefined {
  if (!exists(root)) return undefined;
  checkPrivate(root, "dir");
  return readRemotes(root).find((entry) => entry.remote === remote)?.instance;
}

/** Binds an unknown `remote` to `instance` for good; a remote bound to another instance is refused, nothing is written. */
export function rememberRemote(root: string, remote: string, instance: string): { ok: true } | { ok: false; code: "sealed-remote-instance-mismatch"; instance: string } {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  checkPrivate(root, "dir");
  return withLock(root, "remotes", () => {
    const remotes = readRemotes(root);
    const known = remotes.find((entry) => entry.remote === remote);
    if (known !== undefined) return known.instance === instance ? { ok: true } : { ok: false, code: "sealed-remote-instance-mismatch", instance: known.instance };
    const file: RemoteFile = { v: 1, remotes: [...remotes, { remote, instance }] };
    writeAtomically(root, REMOTES, `${JSON.stringify(file)}\n`);
    return { ok: true };
  });
}
