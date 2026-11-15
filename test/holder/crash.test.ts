import type * as Crypto from "node:crypto";
import type * as Fs from "node:fs";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HolderError } from "../../src/holder/config.js";
import { openState, type OpenStateInput } from "../../src/holder/state.js";
import { tempDir } from "../support/db.js";

// Faults between the steps of a write of the holder's state (architecture.md §16.14 4d-2, B2): `node:fs` and
// `node:crypto` pass through, except where a test arms a fault. No process is killed; every value is invented.

/** `rename`: the n-th rename from now fails (1 = the next one), the ones before it pass. */
/** `beforeOpen`: runs before a file is opened, to act as another start in the window before it. */
const faults = vi.hoisted(() => ({ rename: 0, tmpRandom: null as Buffer | null, beforeOpen: null as ((path: string) => void) | null }));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof Fs>();
  return {
    ...real,
    renameSync: (from: string, to: string): void => {
      if (faults.rename > 0) {
        faults.rename -= 1;
        if (faults.rename === 0) throw Object.assign(new Error("injected fault"), { code: "EIO" });
      }
      real.renameSync(from, to);
    },
    openSync: (path: Fs.PathLike, flags: Fs.OpenMode = "r", mode?: Fs.Mode | null): number => {
      faults.beforeOpen?.(String(path));
      return real.openSync(path, flags, mode);
    },
  };
});

vi.mock("node:crypto", async (importOriginal) => {
  const real = await importOriginal<typeof Crypto>();
  // Only the 6 random bytes of a temporary name are fixed; state ids and nonces stay random.
  return { ...real, randomBytes: (size: number): Buffer => (size === 6 && faults.tmpRandom !== null ? faults.tmpRandom : real.randomBytes(size)) };
});

const NOW = new Date("2026-11-12T10:00:00.000Z");

function input(dir: string): OpenStateInput {
  return { dir, instance: "inst-a", holder: "h-abcd1234", now: NOW, uid: process.getuid?.() ?? -1, host: { machine: "machine-a", boot: "boot-now", local: "a".repeat(64) } };
}

afterEach(() => {
  faults.rename = 0;
  faults.tmpRandom = null;
  faults.beforeOpen = null;
});

describe("a fault between the steps of a write", () => {
  it("between the temporary file and the rename: the old state stays and the next start takes it", async () => {
    const dir = join(tempDir("holder-crash-"), "state");
    const state = openState(input(dir));
    const before = readFileSync(join(dir, "state.json"), "utf8");
    faults.rename = 1;
    await expect(state.setState({ ...state.current(), fresh: false })).rejects.toThrow("injected fault");
    state.release();
    expect(readFileSync(join(dir, "state.json"), "utf8")).toBe(before);
    expect(readdirSync(dir).some((name) => name.startsWith(".state.json.") && name.endsWith(".tmp"))).toBe(true);
    const again = openState(input(dir));
    again.release();
    expect(again.started).toBe("existing");
    expect(again.current().fresh).toBe(true);
  });

  it("a fresh start cut before the rename of state.json stays fresh: the next start completes it", () => {
    const dir = join(tempDir("holder-crash-"), "state");
    // Six empty core files are renamed into place (date-pins.json since 4e-2, manifest.json since 4f-1e-2), the seventh rename is state.json.
    faults.rename = 7;
    expect(() => openState(input(dir))).toThrow("injected fault");
    expect(existsSync(join(dir, "state.json"))).toBe(false);
    expect(existsSync(join(dir, "revocations.jsonl"))).toBe(true);
    expect(existsSync(join(dir, "lock"))).toBe(false);
    const again = openState(input(dir));
    again.release();
    expect(again.started).toBe("fresh");
    expect(again.current().fresh).toBe(true);
  });

  it("a temporary name another writer holds is never overwritten: the write fails instead (O_EXCL)", async () => {
    const dir = join(tempDir("holder-crash-"), "state");
    const state = openState(input(dir));
    const fixed = Buffer.from("0a1b2c3d4e5f", "hex");
    const other = join(dir, `.state.json.${fixed.toString("hex")}.tmp`);
    writeFileSync(other, "the other writer's bytes", { mode: 0o600 });
    const before = readFileSync(join(dir, "state.json"), "utf8");
    faults.tmpRandom = fixed;
    await expect(state.setState({ ...state.current(), fresh: false })).rejects.toThrow(/EEXIST/);
    state.release();
    expect(readFileSync(other, "utf8")).toBe("the other writer's bytes");
    expect(readFileSync(join(dir, "state.json"), "utf8")).toBe(before);
  });
});

describe("another start in the window of clearing a stale lock (S6, commit review)", () => {
  it("replaces the stale lock between the first read and the guard: this start stays busy and the new lock stays", () => {
    const dir = join(tempDir("holder-crash-"), "state");
    openState(input(dir)).release();
    const lock = join(dir, "lock");
    writeFileSync(lock, `${JSON.stringify({ v: 1, pid: 4242, machine: "machine-a", boot: "boot-before", local: "a".repeat(64) })}\n`, { mode: 0o600 });
    // The other start has cleared the stale lock under the guard and runs; then this start takes the guard.
    const other = `${JSON.stringify({ v: 1, pid: 4343, machine: "machine-a", boot: "boot-now", local: "a".repeat(64) })}\n`;
    faults.beforeOpen = (path) => {
      if (path !== `${lock}.clear`) return;
      faults.beforeOpen = null;
      writeFileSync(lock, other, { mode: 0o600 });
    };
    let code: string | undefined;
    try {
      openState(input(dir)).release();
    } catch (error) {
      if (!(error instanceof HolderError)) throw error;
      code = error.code;
    }
    expect(code).toBe("sealed-holder-state-busy");
    expect(readFileSync(lock, "utf8")).toBe(other);
    expect(readdirSync(dir).filter((name) => name.startsWith("lock") || name.startsWith(".lock"))).toEqual(["lock"]);
  });
});
