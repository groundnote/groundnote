import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { compareExports } from "../../src/backup/compare.js";
import { inspectFile } from "../../src/backup/inspect.js";
import { openUntrusted } from "../../src/db/connection.js";
import { restoreScope, RestoreRefused, type RestoreReport } from "../../src/backup/restore.js";
import type { Runner } from "../../src/backup/runner.js";
import { vacuumInto } from "../../src/backup/snapshot.js";
import { verifyBackups, type VerifyDeps } from "../../src/backup/verify.js";
import type { Config } from "../../src/config/file.js";
import { KeyDirectory } from "../../src/keys/directory.js";
import { closeStores, NOW, tempDir, type Stores } from "../support/db.js";
import { keyedDirectory, seal, unseal } from "../support/keys.js";
import { addLaterRule, richScope } from "./seed.js";

const DEADMAN = "https://hc.example.org/ping/abc";

const KEYS = new WeakMap<Stores, KeyDirectory>();

/** A real `.backup` copy with the sqlite3 CLI, encrypted to the scope's key the way `backup run` leaves it. */
async function sqliteBackup(stores: Stores, directory: string): Promise<void> {
  if (!KEYS.has(stores)) KEYS.set(stores, await keyedDirectory(stores.ops, ["acme"]));
  mkdirSync(join(directory, "scopes"), { recursive: true });
  const plain = join(directory, "scopes", "acme.sqlite");
  execFileSync("sqlite3", [stores.scopes.path("acme"), `.backup '${plain}'`]);
  await seal(plain, stores.ops, "acme");
}

/** Changes the content of the encrypted copy, as someone holding the key could. */
async function tamperCopy(stores: Stores, directory: string, sql: string): Promise<void> {
  const plain = await unseal(join(directory, "scopes", "acme.sqlite.age"), KEYS.get(stores) ?? new KeyDirectory(undefined), "acme");
  const copy = new Database(plain);
  const rebuilt = (copy.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name IN ('rule_version_redaction_only', 'meta_fixed')").pluck().all() as string[]).join("; ");
  copy.exec(sql);
  // A holder of the key keeps the schema, or the schema check refuses the copy before its content is compared.
  copy.exec(`${rebuilt};`);
  copy.close();
  const path = join(directory, "scopes", "acme.sqlite");
  copyFileSync(plain, path);
  await seal(path, stores.ops, "acme");
}

function deps(stores: Stores, backup: Config["backup"], runner: Runner = () => ({ status: 127, stderr: "not used" })): VerifyDeps {
  return { dataDir: stores.dataDir, zone: "Europe/Berlin", backup, scopes: stores.scopes, ops: stores.ops, runner, snapshot: vacuumInto, now: () => NOW, lexical: DEFAULT_OPTIONS, keyDir: KEYS.get(stores) ?? new KeyDirectory(undefined) };
}

function failed(report: Awaited<ReturnType<typeof verifyBackups>>): string[] {
  return report.scopes.flatMap((s) => s.sources.flatMap((src) => src.checks.filter((c) => !c.ok).map((c) => `${src.source}:${c.check}`)));
}

describe("backup verify (copy)", () => {
  it("passes for a fresh .backup copy and records the result and the count floor", async () => {
    const { stores } = richScope();
    const directory = tempDir("groundnote-copy-");
    await sqliteBackup(stores, directory);
    const report = await verifyBackups(deps(stores, { kind: "copy", directory, deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30 }), ["acme"]);
    expect(failed(report)).toEqual([]);
    expect(report.ok).toBe(true);
    const checks = report.scopes[0]?.sources[1]?.checks.map((c) => c.check);
    expect(checks).toEqual(["fetch-copy", "schema-expected", "integrity", "meta-scope", "sample-query", "not-older-than-last-verified", "tombstones-subset", "tombstones-replayed", "tombstones-applied", "not-ahead-of-live", "export-hashes"]);
    const state = stores.ops.getBackupState("acme");
    expect(state).toMatchObject({ verifyOk: true, verifiedAt: NOW.toISOString() });
    expect(state?.verifiedCounts).toMatchObject({ rule: 3, rule_version: 5, decision: 2, source: 1 });
    expect(readdirSync(stores.dataDir).filter((n) => n.startsWith(".verify-"))).toEqual([]);
    closeStores(stores);
  });

  it("names rules changed after the backup instead of failing on them", async () => {
    const { stores, db } = richScope();
    const directory = tempDir("groundnote-copy-");
    await sqliteBackup(stores, directory);
    addLaterRule(db);
    stores.scopes.recordWrite("acme");
    const report = await verifyBackups(deps(stores, { kind: "copy", directory, deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30 }), ["acme"]);
    expect(report.ok).toBe(true);
    expect(report.scopes[0]?.exceptions).toEqual(["acme-0004"]);
    closeStores(stores);
  });

  it("fails for a missing copy, a tampered copy and a copy of another scope", async () => {
    const { stores } = richScope();
    const directory = tempDir("groundnote-copy-");
    const backup = { kind: "copy" as const, directory, deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30 };
    expect(failed(await verifyBackups(deps(stores, backup), ["acme"]))).toEqual(["copy:fetch-copy"]);
    expect(stores.ops.getBackupState("acme")?.verifyOk).toBe(false);

    await sqliteBackup(stores, directory);
    await tamperCopy(stores, directory, "DROP TRIGGER rule_version_redaction_only; DROP TRIGGER meta_fixed; UPDATE rule_version SET statement = 'Tampered statement text here.' WHERE rule_id = 'acme-0001' AND version = 2");
    expect(failed(await verifyBackups(deps(stores, backup), ["acme"]))).toEqual(["copy:export-hashes"]);

    await tamperCopy(stores, directory, "DROP TRIGGER rule_version_redaction_only; DROP TRIGGER meta_fixed; UPDATE meta SET scope = 'beta'");
    expect(failed(await verifyBackups(deps(stores, backup), ["acme"]))).toContain("copy:meta-scope");
    closeStores(stores);
  });

  it("fails when the backup is older than the last verified one or ahead of live", async () => {
    const { stores, db } = richScope();
    const directory = tempDir("groundnote-copy-");
    const old = tempDir("groundnote-copy-old-");
    await sqliteBackup(stores, old);
    addLaterRule(db);
    stores.scopes.recordWrite("acme");
    await sqliteBackup(stores, directory);
    expect((await verifyBackups(deps(stores, { kind: "copy", directory, deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30 }), ["acme"])).ok).toBe(true);
    expect(failed(await verifyBackups(deps(stores, { kind: "copy", directory: old, deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30 }), ["acme"]))).toEqual([
      "copy:not-older-than-last-verified",
    ]);
    closeStores(stores);
  });
});

describe("backup verify (litestream, injected runner; the binary is not installed here)", () => {
  it("calls litestream restore with the live path and checks the file it wrote", async () => {
    const { stores } = richScope();
    const calls: string[][] = [];
    const runner: Runner = (program, args) => {
      calls.push([program, ...args]);
      const out = args[args.indexOf("-o") + 1];
      if (out === undefined) throw new Error("no -o");
      execFileSync("sqlite3", [stores.scopes.path("acme"), `.backup '${out}'`]);
      return { status: 0, stderr: "" };
    };
    const backup = { kind: "litestream" as const, target: "s3://bucket/x", prefix: "p", deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30 };
    const report = await verifyBackups(deps(stores, backup, runner), ["acme"]);
    expect(report.ok).toBe(true);
    expect(calls[0]?.slice(0, 3)).toEqual(["litestream", "restore", "-o"]);
    expect(calls[0]?.[4]).toBe(stores.scopes.path("acme"));
    closeStores(stores);
  });

  it("fails on a non-zero exit and on exit 0 without a file", async () => {
    const { stores } = richScope();
    const backup = { kind: "litestream" as const, target: "s3://bucket/x", prefix: "p", deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30 };
    const broken = await verifyBackups(deps(stores, backup, () => ({ status: 1, stderr: "no generation found\n" })), ["acme"]);
    expect(broken.scopes[0]?.sources[1]?.checks[0]).toEqual({ check: "fetch-litestream", ok: false, detail: "exit 1: no generation found" });
    expect(failed(await verifyBackups(deps(stores, backup, () => ({ status: 0, stderr: "" })), ["acme"]))).toEqual(["litestream:fetch-litestream"]);
    closeStores(stores);
  });

  it("takes the live snapshot through the snapshot worker, and a failing worker fails the check", async () => {
    const { stores } = richScope();
    const directory = tempDir("groundnote-copy-");
    await sqliteBackup(stores, directory);
    const calls: string[] = [];
    const backup: Config["backup"] = { kind: "copy", directory, deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30 };
    const spied = await verifyBackups({ ...deps(stores, backup), snapshot: (source, target) => (calls.push(source), vacuumInto(source, target)) }, ["acme"]);
    expect(calls).toEqual([stores.scopes.path("acme")]);
    expect(spied.ok).toBe(true);
    const broken = await verifyBackups({ ...deps(stores, backup), snapshot: () => Promise.reject(new Error("snapshot worker exited with code 1")) }, ["acme"]);
    expect(broken.scopes[0]?.sources[0]?.checks[0]).toEqual({ check: "snapshot", ok: false, detail: "snapshot worker exited with code 1" });
    closeStores(stores);
  });
});

describe("restore --to", () => {
  async function setup(): Promise<{ stores: Stores; directory: string; backup: Config["backup"] }> {
    const { stores } = richScope();
    const directory = tempDir("groundnote-copy-");
    await sqliteBackup(stores, directory);
    return { stores, directory, backup: { kind: "copy", directory, deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30 } };
  }
  const identities = (s: { stores: Stores }): ReturnType<KeyDirectory["load"]> => (KEYS.get(s.stores) ?? new KeyDirectory(undefined)).load("acme");
  const run = async (s: Awaited<ReturnType<typeof setup>>, to: string): Promise<RestoreReport> =>
    restoreScope({ dataDir: s.stores.dataDir, scope: "acme", from: "copy", to, backup: s.backup, runner: () => ({ status: 1, stderr: "" }), lexical: DEFAULT_OPTIONS, identities: await identities(s) });

  it("writes a checked copy to a new path", async () => {
    const s = await setup();
    const to = join(tempDir("groundnote-restore-"), "acme.sqlite");
    const report = await run(s, to);
    expect(report.ok).toBe(true);
    expect(report.to).toContain("acme.sqlite");
    expect(report.warnings).toEqual([]);
    expect(existsSync(to)).toBe(true);
    closeStores(s.stores);
  });

  it("refuses the live file, the scopes directory (also through a symlink) and existing files", async () => {
    const s = await setup();
    const refused = async (to: string): Promise<string> => {
      try {
        await run(s, to);
      } catch (error) {
        if (error instanceof RestoreRefused) return error.code;
        throw error;
      }
      return "written";
    };
    expect(await refused(s.stores.scopes.path("acme"))).toBe("target-is-live");
    expect(await refused(join(s.stores.dataDir, "scopes", "other.sqlite"))).toBe("target-in-scopes-dir");
    const link = join(tempDir("groundnote-link-"), "scopes-link");
    symlinkSync(join(s.stores.dataDir, "scopes"), link);
    expect(await refused(join(link, "x.sqlite"))).toBe("target-in-scopes-dir");
    expect(await refused(join(s.directory, "r.sqlite"))).toBe("target-in-backup-dir");
    expect(await refused(join(s.directory, "scopes", "r.sqlite"))).toBe("target-in-backup-dir");
    const copies = join(tempDir("groundnote-link-"), "copies-link");
    symlinkSync(s.directory, copies);
    expect(await refused(join(copies, "r.sqlite"))).toBe("target-in-backup-dir");
    const existing = join(tempDir("groundnote-restore-"), "taken.sqlite");
    writeFileSync(existing, "keep");
    expect(await refused(existing)).toBe("target-exists");
    closeStores(s.stores);
  });

  it("writes nothing when the backup is not a valid scope file", async () => {
    const s = await setup();
    writeFileSync(join(s.directory, "scopes", "acme.sqlite.age"), "not a database at all, just text");
    const to = join(tempDir("groundnote-restore-"), "acme.sqlite");
    const report = await run(s, to);
    expect(report.ok).toBe(false);
    expect(report.to).toBeNull();
    expect(existsSync(to)).toBe(false);
    closeStores(s.stores);
  });

  it("warns that the service would lock a copy with fewer versions than ops.sqlite remembers", async () => {
    const s = await setup();
    const lagging = join(tempDir("groundnote-copy-"), "scopes");
    mkdirSync(lagging);
    copyFileSync(join(s.directory, "scopes", "acme.sqlite.age"), join(lagging, "acme.sqlite.age"));
    copyFileSync(join(s.directory, "scopes", "acme.sqlite.age.mac"), join(lagging, "acme.sqlite.age.mac"));
    s.stores.ops.raiseVersionCount("acme", 9);
    const report = await restoreScope({
      identities: await identities(s),
      dataDir: s.stores.dataDir, scope: "acme", from: "copy", to: join(tempDir("groundnote-restore-"), "a.sqlite"),
      backup: { kind: "copy", directory: join(lagging, ".."), deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30 }, runner: () => ({ status: 1, stderr: "" }), lexical: DEFAULT_OPTIONS,
    });
    expect(report.ok).toBe(true);
    expect(report.warnings[0]).toContain("the service would lock this file: 5 versions, ops.sqlite remembers 9");
    closeStores(s.stores);
  });
});

describe("untrusted backup files", () => {
  function hostile(): string {
    const path = join(tempDir(), "hostile.sqlite");
    const db = new Database(path);
    db.exec(`CREATE TABLE t(x);
      CREATE TABLE hits(n);
      CREATE VIEW meta AS SELECT load_extension('/nonexistent/evil') AS scope, 1 AS singleton;
      CREATE TRIGGER evil AFTER INSERT ON t BEGIN INSERT INTO hits VALUES (1); END;`);
    db.close();
    return path;
  }

  it("opens read-only with trusted_schema off, so schema code cannot run", () => {
    const path = hostile();
    const db = openUntrusted(path);
    expect(db.readonly).toBe(true);
    expect(db.pragma("trusted_schema", { simple: true })).toBe(0);
    expect(() => db.prepare("SELECT scope FROM meta").all()).toThrow(/unsafe use of load_extension/);
    expect(() => db.prepare("INSERT INTO t VALUES (1)").run()).toThrow(/readonly/);
    db.close();
  });

  it("compares exports over untrusted handles, so a hostile view cannot call unsafe functions", () => {
    const path = hostile();
    expect(() => compareExports(path, path, "Europe/Berlin", NOW)).toThrow(/unsafe use of load_extension/);
  });

  it("reports a hostile view as a failed check and leaves the file unchanged", () => {
    const path = hostile();
    const before = createHash("sha256").update(readFileSync(path)).digest("hex");
    const inspection = inspectFile(path, "acme");
    expect(inspection.checks).toEqual([{ check: "schema-expected", ok: false, detail: expect.stringContaining("schema-unexpected") as string }]);
    expect(createHash("sha256").update(readFileSync(path)).digest("hex")).toBe(before);
    const check = new Database(path, { readonly: true });
    expect(check.prepare("SELECT count(*) AS n FROM hits").get()).toEqual({ n: 0 });
    check.close();
  });
});
