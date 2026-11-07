import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { BackupRefused } from "../../src/backup/directory.js";
import { inspectFile } from "../../src/backup/inspect.js";
import { runBackup, type RunDeps } from "../../src/backup/run.js";
import { vacuumInto, type Snapshot } from "../../src/backup/snapshot.js";
import type { Config } from "../../src/config/file.js";
import { RunAnswer } from "../../src/backup/schemas.js";
import { KeyDirectory } from "../../src/keys/directory.js";
import { closeStores, insert, NOW, openStores, ruleRow, tempDir, type Stores } from "../support/db.js";
import { keyedDirectory, seal, unseal } from "../support/keys.js";
import { richScope } from "./seed.js";

const DEADMAN = "https://hc.example.org/ping/abc";

function copyBackup(directory: string): Config["backup"] {
  return { kind: "copy", directory, deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30 };
}

const KEYS = new WeakMap<Stores, KeyDirectory>();

function deps(stores: Stores, backup: Config["backup"], snapshot: Snapshot = vacuumInto): RunDeps {
  return { dataDir: stores.dataDir, backup, configured: ["acme", "beta"], scopes: stores.scopes, ops: stores.ops, snapshot, now: () => NOW, keyDir: KEYS.get(stores) ?? new KeyDirectory(undefined) };
}

/** `richScope` with a registered key for the instance and the scope. */
async function keyedScope(): Promise<ReturnType<typeof richScope>> {
  const scope = richScope();
  KEYS.set(scope.stores, await keyedDirectory(scope.stores.ops, ["acme"]));
  return scope;
}

const sha = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
const leftovers = (dir: string): string[] => readdirSync(dir).filter((n) => n.includes(".tmp-"));

describe("vacuumInto (worker thread)", () => {
  it("writes a consistent snapshot of a live WAL file and rejects a missing source", async () => {
    const { stores } = richScope();
    const target = join(tempDir("groundnote-snap-"), "acme.sqlite");
    await vacuumInto(stores.scopes.path("acme"), target);
    expect(inspectFile(target, "acme").checks.every((c) => c.ok)).toBe(true);
    await expect(vacuumInto(join(stores.dataDir, "missing.sqlite"), `${target}.2`)).rejects.toThrow();
    expect(existsSync(`${target}.2`)).toBe(false);
    closeStores(stores);
  });
});

describe("backup run (copy)", () => {
  it("copies ops.sqlite first, then every created scope, 0600, and records the run", async () => {
    const { stores } = await keyedScope();
    const directory = realpathSync(tempDir("groundnote-copy-"));
    const order: string[] = [];
    const answer = await runBackup(deps(stores, copyBackup(directory), (source, target) => {
      order.push(source.split("/").at(-1) ?? "");
      return vacuumInto(source, target);
    }));
    expect(RunAnswer.parse(answer)).toEqual(answer);
    expect(order).toEqual(["ops.sqlite", "acme.sqlite"]);
    expect(answer).toMatchObject({ ok: true, kind: "copy", ran: true, ops: { ok: true, file: join(directory, "ops.sqlite.age") } });
    const scopeFile = join(directory, "scopes", "acme.sqlite.age");
    expect(answer.scopes).toEqual([{ scope: "acme", ok: true, file: scopeFile, bytes: expect.any(Number) as number, key_id: stores.ops.currentKeyId("acme") ?? "", sha256: sha(scopeFile) }]);
    for (const file of [join(directory, "ops.sqlite.age"), join(directory, "scopes", "acme.sqlite.age")]) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    expect(statSync(join(directory, "scopes")).mode & 0o777).toBe(0o700);
    const decrypted = await unseal(scopeFile, KEYS.get(stores) ?? new KeyDirectory(undefined), "acme");
    expect(inspectFile(decrypted, "acme").checks.every((c) => c.ok)).toBe(true);
    expect(stores.ops.getBackupState("acme")?.lastBackupAt).toBe(NOW.toISOString());
    expect(stores.ops.lastBackupRun("run")).toMatchObject({ ok: true, backupKind: "copy", result: answer });
    expect(stores.ops.opsBackupAt()).toBe(NOW.toISOString());
    expect([...leftovers(directory), ...leftovers(join(directory, "scopes"))]).toEqual([]);
    closeStores(stores);
  });

  it("never replaces a copy with a shrunken state, and keeps the previous copy", async () => {
    const { stores } = await keyedScope();
    const directory = realpathSync(tempDir("groundnote-copy-"));
    await runBackup(deps(stores, copyBackup(directory)));
    const file = join(directory, "scopes", "acme.sqlite.age");
    const plain = await unseal(file, KEYS.get(stores) ?? new KeyDirectory(undefined), "acme");
    const fuller = new Database(plain);
    insert(fuller, "rule", ruleRow(9));
    fuller.close();
    copyFileSync(plain, join(directory, "scopes", "acme.sqlite"));
    await seal(join(directory, "scopes", "acme.sqlite"), stores.ops, "acme");
    const before = sha(file);
    const answer = await runBackup(deps(stores, copyBackup(directory)));
    expect(answer.ok).toBe(false);
    expect(answer.ops?.ok).toBe(true);
    expect(answer.scopes[0]).toMatchObject({ scope: "acme", ok: false, bytes: null });
    expect(answer.scopes[0]?.detail).toMatch(/no-regression: rule 3 < 4/);
    expect(sha(file)).toBe(before);
    expect(leftovers(join(directory, "scopes"))).toEqual([]);
    expect(stores.ops.lastBackupRun("run")?.ok).toBe(false);
    closeStores(stores);
  });

  it("does not copy a locked scope", async () => {
    const { stores } = await keyedScope();
    closeStores(stores);
    const reopened = openStores(stores.dataDir);
    KEYS.set(reopened, KEYS.get(stores) ?? new KeyDirectory(undefined));
    reopened.ops.raiseVersionCount("acme", 99);
    const directory = realpathSync(tempDir("groundnote-copy-"));
    const answer = await runBackup(deps(reopened, copyBackup(directory)));
    expect(answer.scopes).toEqual([{ scope: "acme", ok: false, file: join(directory, "scopes", "acme.sqlite.age"), bytes: null, detail: "scope-locked: versions-missing" }]);
    expect(existsSync(join(directory, "scopes", "acme.sqlite.age"))).toBe(false);
    expect(answer.ops?.ok).toBe(true);
    expect(reopened.ops.getBackupState("acme")?.lastBackupAt).toBeNull();
    closeStores(reopened);
  });

  it("removes the temporary file when the snapshot fails", async () => {
    const { stores } = await keyedScope();
    const directory = realpathSync(tempDir("groundnote-copy-"));
    const answer = await runBackup(deps(stores, copyBackup(directory), (_source, target) => {
      writeFileSync(target, "partial");
      return Promise.reject(new Error("disk full"));
    }));
    expect(answer.ok).toBe(false);
    expect(answer.ops).toMatchObject({ ok: false, bytes: null, detail: "disk full" });
    expect(readdirSync(directory).filter((n) => n !== "scopes")).toEqual([]);
    expect(readdirSync(join(directory, "scopes"))).toEqual([]);
    expect(readdirSync(stores.dataDir).filter((n) => n.startsWith(".backup-"))).toEqual([]);
    closeStores(stores);
  });

  it.each([
    ["not a database", (file: string) => { writeFileSync(file, "x".repeat(4096)); }, /no-regression: previous copy unreadable: copy-unauthenticated/],
    ["not readable", (file: string) => { chmodSync(file, 0o000); }, /no-regression: previous copy unreadable: EACCES/],
  ])("never replaces a previous copy that is %s, and keeps it", async (_name, spoil, message) => {
    const { stores } = await keyedScope();
    const directory = realpathSync(tempDir("groundnote-copy-"));
    await runBackup(deps(stores, copyBackup(directory)));
    const file = join(directory, "scopes", "acme.sqlite.age");
    spoil(file);
    const before = statSync(file);
    const answer = await runBackup(deps(stores, copyBackup(directory)));
    expect(answer.ok).toBe(false);
    expect(answer.ops?.ok).toBe(true);
    expect(answer.scopes[0]).toMatchObject({ scope: "acme", ok: false, bytes: null });
    expect(answer.scopes[0]?.detail).toMatch(message);
    const after = statSync(file);
    expect([after.ino, after.size, after.mtimeMs, after.mode]).toEqual([before.ino, before.size, before.mtimeMs, before.mode]);
    expect(leftovers(join(directory, "scopes"))).toEqual([]);
    closeStores(stores);
  });

  it("holds the copy to the verified floor even without a previous copy", async () => {
    const { stores } = await keyedScope();
    stores.ops.recordVerify("acme", { ok: true, result: {}, counts: { rule: 99 } });
    const directory = realpathSync(tempDir("groundnote-copy-"));
    const answer = await runBackup(deps(stores, copyBackup(directory)));
    expect(answer.ok).toBe(false);
    expect(answer.scopes[0]?.detail).toMatch(/no-regression: rule 3 < 99/);
    expect(existsSync(join(directory, "scopes", "acme.sqlite.age"))).toBe(false);
    expect(stores.ops.getBackupState("acme")?.lastBackupAt).toBeNull();
    closeStores(stores);
  });

  it("fails a scope without a backup_state row before copying, and still records the run", async () => {
    const { stores } = await keyedScope();
    closeStores(stores);
    const fresh = openStores(tempDir("groundnote-fresh-"));
    KEYS.set(fresh, await keyedDirectory(fresh.ops, ["acme"]));
    mkdirSync(join(fresh.dataDir, "scopes"), { recursive: true, mode: 0o700 });
    copyFileSync(join(stores.dataDir, "scopes", "acme.sqlite"), fresh.scopes.path("acme"));
    expect(fresh.ops.getBackupState("acme")).toBeUndefined();
    const directory = realpathSync(tempDir("groundnote-copy-"));
    const answer = await runBackup(deps(fresh, copyBackup(directory)));
    expect(answer.ok).toBe(false);
    expect(answer.ops?.ok).toBe(true);
    expect(answer.scopes).toEqual([{ scope: "acme", ok: false, file: join(directory, "scopes", "acme.sqlite.age"), bytes: null, detail: "backup-state-missing: no backup_state row for the scope" }]);
    expect(existsSync(join(directory, "scopes", "acme.sqlite.age"))).toBe(false);
    expect(fresh.ops.lastBackupRun("run")).toMatchObject({ ok: false, result: answer });
    closeStores(fresh);
  });

  it.each([
    ["a missing directory", (d: string) => join(d, "absent"), /does not exist/],
    ["a group-readable directory", (d: string) => (chmodSync(d, 0o750), d), /mode 750/],
    ["a file", (d: string) => (writeFileSync(join(d, "f"), ""), join(d, "f")), /not a directory/],
    ["the data dir", (_d: string, data: string) => data, /inside the data dir/],
    ["a directory inside the data dir", (_d: string, data: string) => (mkdirSync(join(data, "b"), { mode: 0o700 }), join(data, "b")), /inside the data dir/],
  ])("refuses %s with backup-directory-invalid and writes nothing", async (_name, make, message) => {
    const { stores } = await keyedScope();
    const directory = make(tempDir("groundnote-copy-"), stores.dataDir);
    const run = runBackup(deps(stores, copyBackup(directory)));
    await expect(run).rejects.toBeInstanceOf(BackupRefused);
    await expect(run).rejects.toMatchObject({ code: "backup-directory-invalid", message: expect.stringMatching(message) as string });
    expect(stores.ops.lastBackupRun("run")).toBeUndefined();
    closeStores(stores);
  });

  it("refuses a directory that holds the data dir, and writes nothing", async () => {
    const outer = realpathSync(tempDir("groundnote-outer-"));
    chmodSync(outer, 0o700);
    vi.stubEnv("TMPDIR", outer);
    const { stores } = await keyedScope();
    vi.unstubAllEnvs();
    const run = runBackup(deps(stores, copyBackup(outer)));
    await expect(run).rejects.toMatchObject({ code: "backup-directory-invalid", message: expect.stringContaining("lies inside") as string });
    expect(existsSync(join(outer, "scopes"))).toBe(false);
    expect(stores.ops.lastBackupRun("run")).toBeUndefined();
    closeStores(stores);
  });

  it("with the mount guard: refuses a folder on the device of / and writes nothing, another device runs", async () => {
    const { stores } = await keyedScope();
    const directory = realpathSync(tempDir("groundnote-copy-"));
    const refused = runBackup({ ...deps(stores, copyBackup(directory)), mountGuard: () => true });
    await expect(refused).rejects.toMatchObject({ code: "backup-directory-invalid", message: expect.stringContaining("lies on the same device as /") as string });
    expect(readdirSync(directory)).toEqual([]);
    expect(stores.ops.lastBackupRun("run")).toBeUndefined();
    const asked: string[] = [];
    const answer = await runBackup({ ...deps(stores, copyBackup(directory)), mountGuard: (path) => (asked.push(path), false) });
    expect(answer.ok).toBe(true);
    expect(asked).toEqual([directory]);
    closeStores(stores);
  });
});

describe("backup run (litestream)", () => {
  it("copies nothing and says so", async () => {
    const { stores } = richScope();
    const answer = await runBackup(deps(stores, { kind: "litestream", target: "s3://b/g", prefix: "g", deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30 }, () => Promise.reject(new Error("must not snapshot"))));
    expect(answer).toEqual({
      ok: true,
      kind: "litestream",
      ran: false,
      started_at: NOW.toISOString(),
      finished_at: NOW.toISOString(),
      message: "Litestream replicates continuously; nothing to copy",
      ops: null,
      scopes: [],
    });
    expect(stores.ops.lastBackupRun("run")).toMatchObject({ backupKind: "litestream", ok: true });
    expect(stores.ops.opsBackupAt()).toBeNull();
    closeStores(stores);
  });
});
