import type * as Fs from "node:fs";
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../../src/config/file.js";
import { archiveCount, archiveStrays, deleteArchives } from "../../src/redaction/purge.js";
import { tempDir } from "../support/db.js";

const hook = vi.hoisted(() => ({ afterRemove: null as (() => void) | null }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  return {
    ...actual,
    rmSync: (...args: Parameters<typeof actual.rmSync>): void => {
      actual.rmSync(...args);
      const after = hook.afterRemove;
      hook.afterRemove = null;
      after?.();
    },
  };
});

afterEach(() => {
  hook.afterRemove = null;
});

/** Two archives of `acme` in an export directory, and a folder elsewhere that holds a file of the same name. */
function exportsWithVictim(): { backup: Config["backup"]; folder: string; first: string; second: string; victims: string; victim: string } {
  const root = realpathSync(tempDir("groundnote-exports-"));
  const folder = join(root, "acme");
  mkdirSync(folder);
  const first = "acme-export-20260101T000000Z.tar.gz.age";
  const second = "acme-export-20260102T000000Z.tar.gz.age";
  writeFileSync(join(folder, first), "a");
  writeFileSync(join(folder, second), "b");
  const victims = realpathSync(tempDir("groundnote-victims-"));
  const victim = join(victims, second);
  writeFileSync(victim, "not an archive of this folder");
  return { backup: { kind: "copy", directory: "/nonexistent", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30, export_directory: root }, folder, first, second, victims, victim };
}

describe("deleteArchives goes by name in a folder others may reach (docs/redaction.md 4.4)", () => {
  it("control: without a swap every archive goes", () => {
    const e = exportsWithVictim();
    expect(deleteArchives(e.backup, "acme")).toEqual({ removed: 2, failed: false });
  });

  it("a renamed copy stays and keeps the purge open, and the archives beside it go", () => {
    const e = exportsWithVictim();
    const renamed = "acme-export-x.tar.gz.bak";
    writeFileSync(join(e.folder, renamed), "a copy with its content");
    expect(archiveCount(e.backup, "acme")).toBe(2);
    expect(archiveStrays(e.backup, "acme")).toBe(1);
    expect(deleteArchives(e.backup, "acme")).toEqual({ removed: 2, failed: true });
    expect(readdirSync(e.folder)).toEqual([renamed]);
    expect(archiveStrays(e.backup, "acme")).toBe(1);
  });

  it("no export directory and no folder hold no stray, and a name of another scope is none", () => {
    const e = exportsWithVictim();
    writeFileSync(join(e.folder, "beta-export-x.tar.gz.bak"), "not of this scope");
    expect(archiveStrays(e.backup, "acme")).toBe(0);
    expect(archiveStrays(e.backup, "gamma")).toBe(0);
    expect(archiveStrays({ kind: "copy", directory: "/nonexistent", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 }, "acme")).toBe(0);
  });

  it("takes only archive endings: a live file of a scope named <scope>-export-x is never deleted, and it keeps the purge open", () => {
    const e = exportsWithVictim();
    const live = "acme-export-x.sqlite";
    for (const name of [live, `${live}-wal`, `${live}-shm`, `${live}.age`]) writeFileSync(join(e.folder, name), "live");
    expect(deleteArchives(e.backup, "acme")).toEqual({ removed: 2, failed: true });
    for (const name of [live, `${live}-wal`, `${live}-shm`, `${live}.age`]) expect(existsSync(join(e.folder, name))).toBe(true);
  });

  it("no such folder is nothing to delete", () => {
    expect(deleteArchives({ ...exportsWithVictim().backup, export_directory: realpathSync(tempDir("groundnote-none-")) }, "acme")).toEqual({ removed: 0, failed: false });
  });

  it("a missing export root is no empty folder: the volume may only be away, and the purge stays open", () => {
    const e = exportsWithVictim();
    expect(deleteArchives({ ...e.backup, export_directory: `${e.backup.export_directory ?? ""}.unmounted` }, "acme")).toEqual({ removed: 0, failed: true });
  });

  it("with the mount guard: a root without a mount of its own deletes nothing, and the purge stays open", () => {
    const e = exportsWithVictim();
    expect(deleteArchives(e.backup, "acme", undefined, () => true)).toEqual({ removed: 0, failed: true });
    expect(existsSync(join(e.folder, e.first))).toBe(true);
    expect(deleteArchives(e.backup, "acme", undefined, () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); })).toEqual({ removed: 0, failed: true });
    expect(deleteArchives(e.backup, "acme", undefined, () => false)).toEqual({ removed: 2, failed: false });
  });

  it("deletes nothing through a link in place of the folder, and the purge stays open", () => {
    const e = exportsWithVictim();
    renameSync(e.folder, `${e.folder}.real`);
    symlinkSync(e.victims, e.folder);
    expect(deleteArchives(e.backup, "acme")).toEqual({ removed: 0, failed: true });
    expect(existsSync(e.victim)).toBe(true);
  });

  it("stops at a folder swapped after the first deletion, and the purge stays open", () => {
    const e = exportsWithVictim();
    hook.afterRemove = () => {
      renameSync(e.folder, `${e.folder}.real`);
      symlinkSync(e.victims, e.folder);
    };
    expect(deleteArchives(e.backup, "acme")).toEqual({ removed: 1, failed: true });
    expect(existsSync(e.victim)).toBe(true);
  });
});
