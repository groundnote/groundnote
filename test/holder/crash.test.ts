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

const faults = vi.hoisted(() => ({ rename: 0, link: 0, tmpRandom: null as Buffer | null }));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof Fs>();
  const injected = (): Error => Object.assign(new Error("injected fault"), { code: "EIO" });
  return {
    ...real,
    renameSync: (from: string, to: string): void => {
      if (faults.rename > 0) {
        faults.rename -= 1;
        throw injected();
      }
      real.renameSync(from, to);
    },
    linkSync: (from: string, to: string): void => {
      if (faults.link > 0) {
        faults.link -= 1;
        if (faults.link === 0) throw injected();
      }
      real.linkSync(from, to);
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
  return { dir, instance: "inst-a", holder: "h-abcd1234", now: NOW, uid: process.getuid?.() ?? -1 };
}

afterEach(() => {
  faults.rename = 0;
  faults.link = 0;
  faults.tmpRandom = null;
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

  it("in the middle of a fresh start: the directory is corrupt and never starts fresh over it", () => {
    const dir = join(tempDir("holder-crash-"), "state");
    faults.link = 3;
    expect(() => openState(input(dir))).toThrow("injected fault");
    expect(existsSync(join(dir, "state.json"))).toBe(false);
    expect(existsSync(join(dir, "lock"))).toBe(false);
    let code: string | undefined;
    try {
      openState(input(dir)).release();
    } catch (error) {
      if (!(error instanceof HolderError)) throw error;
      code = error.code;
    }
    expect(code).toBe("sealed-holder-state-corrupt");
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
