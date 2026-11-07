import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BackupRefused } from "../../src/backup/directory.js";
import { probeBackups, type ProbeDeps } from "../../src/backup/probe.js";
import { runBackup } from "../../src/backup/run.js";
import type { Runner } from "../../src/backup/runner.js";
import { vacuumInto } from "../../src/backup/snapshot.js";
import type { Config } from "../../src/config/file.js";
import { sha256Hex } from "../../src/export/export.js";
import { ProbeAnswer } from "../../src/backup/schemas.js";
import { hasAgeHeader } from "../../src/keys/age.js";
import { INSTANCE_KEY, KeyDirectory } from "../../src/keys/directory.js";
import { archiveSecond } from "../../src/domain/archive-name.js";
import { deleteArchives } from "../../src/redaction/purge.js";
import { closeStores, NOW, tempDir, type Stores } from "../support/db.js";
import { keyedDirectory, seal, unseal } from "../support/keys.js";
import { addLaterRule, richScope } from "./seed.js";

const DEADMAN = "https://hc.example.org/ping/abc";
const unusedRunner: Runner = () => ({ status: 127, stderr: "not used" });

const KEYS = new WeakMap<Stores, KeyDirectory>();

function deps(stores: Stores, backup: Config["backup"], runner: Runner = unusedRunner): ProbeDeps {
  return { dataDir: stores.dataDir, zone: "Europe/Berlin", backup, scopes: stores.scopes, ops: stores.ops, runner, snapshot: vacuumInto, now: () => NOW, lexical: DEFAULT_OPTIONS, keyDir: KEYS.get(stores) ?? new KeyDirectory(undefined) };
}

/** A scope with a fresh copy taken by `backup run`. */
async function backedUp(exportDirectory?: string): Promise<{ stores: Stores; backup: Config["backup"]; directory: string; db: ReturnType<typeof richScope>["db"] }> {
  const { stores, db } = richScope();
  KEYS.set(stores, await keyedDirectory(stores.ops, ["acme"]));
  const directory = realpathSync(tempDir("groundnote-copy-"));
  const backup: Config["backup"] = { kind: "copy", directory, deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30, ...(exportDirectory === undefined ? {} : { export_directory: exportDirectory }) };
  const run = await runBackup({ dataDir: stores.dataDir, backup, configured: ["acme", "beta"], scopes: stores.scopes, ops: stores.ops, snapshot: vacuumInto, now: () => NOW, keyDir: KEYS.get(stores) ?? new KeyDirectory(undefined) });
  expect(run.ok).toBe(true);
  return { stores, backup, directory, db };
}

type CopyBackup = Extract<Config["backup"], { kind: "copy" }>;

/** A scope whose data dir lies inside a folder of its own, mode 0700: `tempDir` follows `TMPDIR`. */
async function nestedData(): Promise<{ stores: Stores; outer: string }> {
  const outer = realpathSync(tempDir("groundnote-outer-"));
  chmodSync(outer, 0o700);
  vi.stubEnv("TMPDIR", outer);
  const { stores } = richScope();
  vi.unstubAllEnvs();
  KEYS.set(stores, await keyedDirectory(stores.ops, ["acme"]));
  return { stores, outer };
}

const failedChecks = (answer: ProbeAnswer): string[] => [
  ...answer.ops.checks.filter((c) => !c.ok).map((c) => `ops:${c.check}`),
  ...answer.scopes.flatMap((s) => s.checks.filter((c) => !c.ok).map((c) => `${s.scope}:${c.check}`)),
];
const probeDirs = (stores: Stores): string[] => readdirSync(stores.dataDir).filter((n) => n.startsWith(".probe-"));

describe("backup probe (copy)", () => {
  it("restores through the real path, compares with live and writes the export of the restored file", async () => {
    const exportDir = realpathSync(tempDir("groundnote-export-"));
    const { stores, backup } = await backedUp(exportDir);
    const answer = await probeBackups(deps(stores, backup), ["acme"]);
    expect(ProbeAnswer.parse(answer)).toEqual(answer);
    expect(failedChecks(answer)).toEqual([]);
    expect(answer.ok).toBe(true);
    expect(answer.ops.checks.map((c) => c.check)).toEqual(["fetch-copy", "schema-expected", "integrity", "schema-version"]);
    expect(answer.scopes[0]?.checks.map((c) => c.check)).toEqual([
      "fetch-copy", "copy-current", "schema-expected", "integrity", "meta-scope", "sample-query", "tombstones-subset", "tombstones-replayed", "tombstones-applied", "not-older-than-last-verified",
      "pair-consistent", "live-snapshot", "not-ahead-of-live", "export-hashes", "export",
    ]);
    const exported = answer.scopes[0]?.export;
    expect(exported?.file).toMatch(new RegExp(`^${join(exportDir, "acme")}/acme-export-20261105T120000\\.000Z-[0-9a-f]{8}\\.tar\\.gz\\.age$`));
    const file = exported?.file ?? "";
    const archive = readFileSync(file);
    expect(hasAgeHeader(archive)).toBe(true);
    const written = archiveSecond(basename(file), "acme");
    expect(written).toBe(NOW.getTime() / 1000);
    expect(archiveSecond(`x-${basename(file)}`, "acme")).toBeNull();
    expect(archiveSecond(`${basename(file)}.bak`, "acme")).toBeNull();
    expect(archiveSecond(`${basename(file)}.sha256`, "acme")).toBe(written);
    const withArchives = { ...backup, export_directory: exportDir };
    expect(deleteArchives(withArchives, "acme", (written ?? 0) - 1).removed).toBe(0);
    expect(readFileSync(file).equals(archive)).toBe(true);
    expect(exported).toEqual({ file, bytes: archive.length, sha256: sha256Hex(archive) });
    expect(readFileSync(`${file}.sha256`, "utf8")).toBe(`${sha256Hex(archive)}  ${basename(file)}\n`);
    for (const path of [file, `${file}.sha256`]) expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(exportDir, "acme")).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(exportDir, "acme")).sort()).toEqual([basename(file), `${basename(file)}.sha256`]);
    expect(stores.ops.getBackupState("acme")).toMatchObject({
      probedAt: NOW.toISOString(), probeOk: true, exportedAt: NOW.toISOString(), exportSha256: sha256Hex(archive),
      verifiedCounts: { rule: 3, rule_version: 5, decision: 2 },
    });
    expect(stores.ops.lastBackupRun("probe")).toMatchObject({ ok: true, result: answer });
    expect(probeDirs(stores)).toEqual([]);

    const again = await probeBackups(deps(stores, backup), ["acme"]);
    expect(failedChecks(again)).toEqual([]);
    const second = again.scopes[0]?.export?.file ?? "";
    expect(second).not.toBe(file);
    expect(readdirSync(join(exportDir, "acme")).sort()).toEqual([basename(file), `${basename(file)}.sha256`, basename(second), `${basename(second)}.sha256`].sort());
    expect(readFileSync(file)).toEqual(archive);
    closeStores(stores);
  });

  it("writes no export without export_directory and names rules changed after the backup", async () => {
    const { stores, backup, db } = await backedUp();
    addLaterRule(db);
    stores.scopes.recordWrite("acme");
    const answer = await probeBackups(deps(stores, backup), ["acme"]);
    expect(answer.ok).toBe(true);
    expect(answer.scopes[0]).toMatchObject({ export: null, exceptions: ["acme-0004"] });
    expect(answer.scopes[0]?.checks.map((c) => c.check)).not.toContain("export");
    expect(stores.ops.getBackupState("acme")).toMatchObject({ probeOk: true, exportedAt: null });
    closeStores(stores);
  });

  it("fails pair-consistent when the ops copy remembers more versions than the scope copy", async () => {
    const { stores, backup, db, directory } = await backedUp();
    addLaterRule(db);
    stores.scopes.recordWrite("acme");
    const opsCopy = join(directory, "ops.sqlite");
    const fresh = join(tempDir("groundnote-ops-"), "ops.sqlite");
    stores.ops.db.prepare("VACUUM INTO ?").run(fresh);
    copyFileSync(fresh, opsCopy);
    await seal(opsCopy, stores.ops, INSTANCE_KEY);
    const answer = await probeBackups(deps(stores, backup), ["acme"]);
    expect(failedChecks(answer)).toEqual(["acme:pair-consistent"]);
    expect(answer.scopes[0]?.checks.find((c) => c.check === "pair-consistent")?.detail).toBe("5 < 6");
    expect(stores.ops.getBackupState("acme")?.probeOk).toBe(false);
    closeStores(stores);
  });

  it("fails without copies, records the failure and keeps the floor", async () => {
    const { stores } = richScope();
    const directory = realpathSync(tempDir("groundnote-copy-"));
    const answer = await probeBackups(deps(stores, { kind: "copy", directory, deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30 }), ["acme"]);
    expect(answer.ok).toBe(false);
    expect(failedChecks(answer)).toEqual(["ops:fetch-copy", "acme:fetch-copy"]);
    expect(stores.ops.getBackupState("acme")).toMatchObject({ probeOk: false, verifiedCounts: null });
    expect(stores.ops.lastBackupRun("probe")?.ok).toBe(false);
    expect(probeDirs(stores)).toEqual([]);
    closeStores(stores);
  });

  it.each([
    ["a missing directory", () => "/nonexistent-groundnote-export", /does not exist/],
    ["a directory inside the data dir", (data: string) => (mkdirSync(join(data, "exports")), join(data, "exports")), /inside the data dir/],
    ["a group-writable directory", () => { const d = realpathSync(tempDir("groundnote-export-")); chmodSync(d, 0o770); return d; }, /writable by group or others/],
    ["an other-writable directory", () => { const d = realpathSync(tempDir("groundnote-export-")); chmodSync(d, 0o707); return d; }, /writable by group or others/],
  ])("refuses %s as export_directory before reading anything", async (_name, make, message) => {
    const { stores, backup } = await backedUp();
    const refused = probeBackups(deps(stores, { ...backup, export_directory: make(stores.dataDir) }), ["acme"]);
    await expect(refused).rejects.toBeInstanceOf(BackupRefused);
    await expect(refused).rejects.toMatchObject({ code: "export-directory-invalid", message: expect.stringMatching(message) as string });
    expect(stores.ops.lastBackupRun("probe")).toBeUndefined();
    expect(probeDirs(stores)).toEqual([]);
    closeStores(stores);
  });

  it.each([
    ["backup.directory", (outer: string, backup: CopyBackup): CopyBackup => ({ ...backup, directory: outer }), "backup-directory-invalid"],
    ["backup.export_directory", (outer: string, backup: CopyBackup): CopyBackup => ({ ...backup, export_directory: outer }), "export-directory-invalid"],
  ])("refuses a data dir inside %s by name, before reading anything", async (_name, layout, code) => {
    const { stores, outer } = await nestedData();
    const directory = realpathSync(tempDir("groundnote-copy-"));
    const backup: CopyBackup = { kind: "copy", directory, deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30 };
    const refused = probeBackups(deps(stores, layout(outer, backup)), ["acme"]);
    await expect(refused).rejects.toBeInstanceOf(BackupRefused);
    await expect(refused).rejects.toMatchObject({ code, message: expect.stringContaining("lies inside") as string });
    expect(stores.ops.lastBackupRun("probe")).toBeUndefined();
    expect(probeDirs(stores)).toEqual([]);
    closeStores(stores);
  });

  it("refuses a backup.directory that run refuses too, instead of failing it as a check", async () => {
    const { stores, backup, directory } = await backedUp();
    chmodSync(directory, 0o750);
    await expect(probeBackups(deps(stores, backup), ["acme"])).rejects.toMatchObject({ code: "backup-directory-invalid", message: expect.stringContaining("mode 750") as string });
    expect(probeDirs(stores)).toEqual([]);
    closeStores(stores);
  });

  it("with the mount guard: refuses a backup or export folder on the device of / before reading anything", async () => {
    const { stores, backup, directory } = await backedUp();
    const exports = realpathSync(tempDir("groundnote-export-"));
    const refused = probeBackups({ ...deps(stores, { ...backup, export_directory: exports }), mountGuard: (path) => path === exports }, ["acme"]);
    await expect(refused).rejects.toMatchObject({ code: "export-directory-invalid", message: expect.stringContaining("lies on the same device as /") as string });
    const unmounted = probeBackups({ ...deps(stores, { ...backup, export_directory: exports }), mountGuard: (path) => path === directory }, ["acme"]);
    await expect(unmounted).rejects.toMatchObject({ code: "backup-directory-invalid", message: expect.stringContaining("lies on the same device as /") as string });
    expect(stores.ops.lastBackupRun("probe")).toBeUndefined();
    expect((await probeBackups({ ...deps(stores, { ...backup, export_directory: exports }), mountGuard: () => false }, ["acme"])).ok).toBe(true);
    closeStores(stores);
  });
});

describe("backup probe (export directory)", () => {
  it("accepts a sticky shared export_directory", async () => {
    const exportDir = realpathSync(tempDir("groundnote-export-"));
    chmodSync(exportDir, 0o1777);
    const { stores, backup } = await backedUp(exportDir);
    const answer = await probeBackups(deps(stores, backup), ["acme"]);
    expect(failedChecks(answer)).toEqual([]);
    expect(statSync(join(exportDir, "acme")).mode & 0o7777).toBe(0o700);
    closeStores(stores);
  });

  it.each([
    ["a symlink", (dir: string) => { symlinkSync(realpathSync(tempDir("groundnote-elsewhere-")), join(dir, "acme")); }, /is not a directory/],
    ["a directory with mode 755", (dir: string) => { mkdirSync(join(dir, "acme"), { mode: 0o755 }); }, /mode 755, not 700/],
  ])("fails the export when <scope> is %s and writes nothing into it", async (_name, place, message) => {
    const exportDir = realpathSync(tempDir("groundnote-export-"));
    place(exportDir);
    const { stores, backup } = await backedUp(exportDir);
    const answer = await probeBackups(deps(stores, backup), ["acme"]);
    expect(failedChecks(answer)).toEqual(["acme:export"]);
    expect(answer.scopes[0]?.checks.at(-1)?.detail).toMatch(message);
    expect(readdirSync(join(exportDir, "acme"))).toEqual([]);
    closeStores(stores);
  });
});

describe("backup probe (litestream)", () => {
  it("restores ops.sqlite and the scope with litestream restore -o", async () => {
    const { stores, directory } = await backedUp();
    const calls: string[][] = [];
    const keys = KEYS.get(stores) ?? new KeyDirectory(undefined);
    const replica = { ops: await unseal(join(directory, "ops.sqlite.age"), keys, INSTANCE_KEY), scope: await unseal(join(directory, "scopes", "acme.sqlite.age"), keys, "acme") };
    const runner: Runner = (program, args) => {
      calls.push([program, ...args.slice(0, 1), ...args.slice(3).map((a) => basename(a))]);
      const out = args[2] ?? "";
      copyFileSync(basename(args[3] ?? "") === "ops.sqlite" ? replica.ops : replica.scope, out);
      return { status: 0, stderr: "" };
    };
    const answer = await probeBackups(deps(stores, { kind: "litestream", target: "s3://b/g", prefix: "g", deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30 }, runner), ["acme"]);
    expect(failedChecks(answer)).toEqual([]);
    expect(answer.kind).toBe("litestream");
    expect(calls).toEqual([["litestream", "restore", "ops.sqlite"], ["litestream", "restore", "acme.sqlite"]]);
    closeStores(stores);
  });

  it("removes the throw-away directory also when the probe throws", async () => {
    const { stores } = richScope();
    const runner: Runner = () => {
      throw new Error("spawn exploded");
    };
    await expect(probeBackups(deps(stores, { kind: "litestream", target: "s3://b/g", prefix: "g", deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30 }, runner), ["acme"])).rejects.toThrow("spawn exploded");
    expect(probeDirs(stores)).toEqual([]);
    expect(existsSync(stores.dataDir)).toBe(true);
    closeStores(stores);
  });
});
