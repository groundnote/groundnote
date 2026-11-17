import { execFileSync, spawn } from "node:child_process";
import type * as Fs from "node:fs";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appendOnlyTables } from "../../src/backup/inspect.js";
import { probeBackups, type ProbeDeps } from "../../src/backup/probe.js";
import { discardedKeyIds, resolveTarget, RestoreRefused, restoreOps, restoreScope, type RestoreInput, type RestoreReport } from "../../src/backup/restore.js";
import { copyPath, fileSha256, opsCopyPath, usableIdentities } from "../../src/backup/fetch.js";
import { inspectOpsFile, runBackup } from "../../src/backup/run.js";
import { vacuumInto } from "../../src/backup/snapshot.js";
import { verifyBackups } from "../../src/backup/verify.js";
import type { Config } from "../../src/config/file.js";
import { openConnection, openUntrusted } from "../../src/db/connection.js";
import { copySchemaProblemOf, CopySchemaUnexpected } from "../../src/db/copy-schema.js";
import { OpsStore } from "../../src/db/ops-store.js";
import { opsMigrations } from "../../src/db/migrations/ops/index.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { ScopeStore } from "../../src/db/scope-store.js";
import { ageFileLimit, encryptFile, generateKey } from "../../src/keys/age.js";
import { INSTANCE_KEY, type KeyDirectory } from "../../src/keys/directory.js";
import { macLine, macPath } from "../../src/keys/mac.js";
import { jsonLogger } from "../../src/log.js";
import { redact, type RedactDeps } from "../../src/redaction/redact.js";
import { redactionFacts, residue } from "../../src/redaction/residue.js";
import { replayIntoCopy, replayIntoLive, type ReplayDeps } from "../../src/redaction/replay.js";
import { DEFAULT_OPTIONS, resolveOptions, type LexicalOptions } from "../../src/search/lexical/options.js";
import { LEXICAL_SCHEMA } from "../../src/search/lexical/schema.js";
import { CANARY_TARGETS, canaryWord, filesHolding, MAIL, seedCanary } from "../support/canary.js";
import { NOW, tempDir } from "../support/db.js";
import { addKey, keyedDirectory, signCopy, unseal } from "../support/keys.js";

// The confirmed blocker: age proves no origin, so whoever may write to backup.directory could author a copy
// that restore accepts. Attacks A, B and V0 to V4 of the review, each with a control that a real copy passes.

const crash = vi.hoisted(() => ({ before: null as RegExp | null, swap: null as { to: RegExp; bytes: Buffer } | null, after: null as { to: RegExp; then: () => void } | null }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  return {
    ...actual,
    renameSync: (from: string, to: string): void => {
      if (crash.before?.test(to) === true) throw new Error("simulated crash before this rename");
      if (crash.swap?.to.test(to) === true) actual.writeFileSync(from, crash.swap.bytes);
      actual.renameSync(from, to);
      const after = crash.after;
      if (after?.to.test(to) === true) {
        crash.after = null;
        after.then();
      }
    },
  };
});

type Backup = Config["backup"];

const copyBackup = (directory: string, maxPlainBytes = 2 ** 30): Backup => ({ kind: "copy", directory, deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: maxPlainBytes });
const LITESTREAM: Backup = { kind: "litestream", target: "s3://b/g", prefix: "g", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 };
const UNUSED_RUNNER = (): { status: number; stderr: string } => ({ status: 127, stderr: "" });
const SWALLOW = "CREATE TRIGGER forged_swallow BEFORE INSERT ON redaction BEGIN SELECT RAISE(IGNORE); END;";
const FLOOR = { rule_version: 999, decision: 999, rule: 999 };
const WITH_TRIGRAMS = resolveOptions({ features: { trigram: true } });

interface Live {
  dataDir: string;
  ops: OpsStore;
  scopes: ScopeStore;
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  crash.before = null;
  crash.swap = null;
  crash.after = null;
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function liveStores(dataDir: string, backup: Backup, lexical: LexicalOptions = DEFAULT_OPTIONS): Live {
  const log = jsonLogger(() => undefined, () => NOW);
  const ops = OpsStore.open(dataDir, () => NOW);
  const replay: ReplayDeps = { ops, lexical, backup, log, dataDir, configured: ["acme"] };
  const scopes = new ScopeStore({ dataDir, scopes: ["acme"], ops, now: () => NOW, log, afterOpen: (scope, db) => { replayIntoLive(replay, scope, db); } });
  cleanups.push(() => {
    scopes.close();
    ops.close();
  });
  return { dataDir, ops, scopes };
}

function redactDeps(live: Live, backup: Backup, lexical: LexicalOptions = DEFAULT_OPTIONS): RedactDeps {
  return { ops: live.ops, scopes: live.scopes, lexical, backup, log: jsonLogger(() => undefined, () => NOW), now: () => NOW };
}

const REQUEST = { scope: "acme", category: "erasure-request", rotateKey: false, decidedBy: "person:1", decidedByIdentity: "a@example.org", channel: "approval", audit: (): void => undefined } as const;

interface Scene {
  word: string;
  directory: string;
  backup: Backup;
  live: Live;
  keyDir: KeyDirectory;
  /** The plaintext an attacker kept from before the redaction. */
  oldPlain: string;
  /** The authentic pair from before the redaction, as restic keeps it. */
  older: { age: Buffer; mac: Buffer };
  /** The authentic pair of the newest run. */
  newest: { age: Buffer; mac: Buffer };
}

const ageOf = (s: Scene): string => copyPath(s.directory, "acme");

function run(s: Pick<Scene, "backup" | "live" | "keyDir">): ReturnType<typeof runBackup> {
  return runBackup({ dataDir: s.live.dataDir, backup: s.backup, configured: ["acme"], scopes: s.live.scopes, ops: s.live.ops, snapshot: vacuumInto, now: () => NOW, keyDir: s.keyDir });
}

const pairOf = (age: string): { age: Buffer; mac: Buffer } => ({ age: readFileSync(age), mac: readFileSync(macPath(age)) });

function placePair(s: Scene, pair: { age: Buffer; mac: Buffer }): void {
  writeFileSync(ageOf(s), pair.age);
  writeFileSync(macPath(ageOf(s)), pair.mac);
}

/** Two authentic runs with a redaction between them. */
async function scene(): Promise<Scene> {
  const word = canaryWord();
  const directory = realpathSync(tempDir("groundnote-copy-"));
  const backup = copyBackup(directory);
  const live = liveStores(tempDir(), backup);
  live.scopes.create("acme");
  seedCanary(live.scopes.open("acme"), word);
  live.scopes.recordWrite("acme");
  const keyDir = await keyedDirectory(live.ops, ["acme"]);
  const oldPlain = join(tempDir(), "old.sqlite");
  live.scopes.open("acme").prepare("VACUUM INTO ?").run(oldPlain);
  expect((await run({ backup, live, keyDir })).ok).toBe(true);
  const older = pairOf(copyPath(directory, "acme"));
  await redact(redactDeps(live, backup), { ...REQUEST, targets: CANARY_TARGETS });
  expect((await run({ backup, live, keyDir })).ok).toBe(true);
  return { word, directory, backup, live, keyDir, oldPlain, older, newest: pairOf(copyPath(directory, "acme")) };
}

/** The target's parent stays empty unless a restore linked something. */
async function restore(s: Scene, overrides: Partial<RestoreInput> = {}): Promise<{ report: RestoreReport; to: string }> {
  const to = join(tempDir("groundnote-restored-"), "restored.sqlite");
  const report = await restoreScope({
    dataDir: s.live.dataDir, scope: "acme", from: "copy", to, backup: s.backup, runner: UNUSED_RUNNER, lexical: DEFAULT_OPTIONS,
    identities: await usableIdentities(s.keyDir, s.live.ops, "acme"), ...overrides,
  });
  if (!report.ok) expect(readdirSync(dirname(to))).toEqual([]);
  return { report, to };
}

const failures = (report: { checks: readonly { check: string; ok: boolean; detail?: string | undefined }[] }): string[] => report.checks.filter((c) => !c.ok).map((c) => `${c.check}: ${c.detail ?? ""}`);

function probeDeps(s: Scene): ProbeDeps {
  return { dataDir: s.live.dataDir, zone: "Europe/Berlin", backup: s.backup, scopes: s.live.scopes, ops: s.live.ops, runner: UNUSED_RUNNER, snapshot: vacuumInto, now: () => NOW, lexical: DEFAULT_OPTIONS, keyDir: s.keyDir };
}

/** The file as someone authored it, encrypted to the public recipient; the `.mac` next to it stays what it was. */
async function placeForged(s: Scene, plain: string): Promise<void> {
  rmSync(ageOf(s), { force: true });
  await encryptFile(plain, ageOf(s), s.live.ops.currentKey("acme")?.recipient ?? "");
}

function forge(path: string, change: (db: Database.Database) => void): string {
  const db = openConnection(path, { mustExist: true });
  change(db);
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.close();
  return path;
}

function hideAppendOnly(db: Database.Database): void {
  const rows = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%append-only%'").all() as { name: string; sql: string }[];
  for (const trigger of rows) {
    if (!/before\s+delete/i.test(trigger.sql)) continue;
    db.exec(`DROP TRIGGER "${trigger.name}"`);
    db.exec(trigger.sql.replaceAll("'append-only'", "'append_only'"));
  }
}

function decoys(s: Scene): string {
  const journal = s.live.ops.redactionJournal("acme");
  return forge(s.oldPlain, (db) => {
    const insert = db.prepare("INSERT INTO redaction (seq, id, target, category, decided_by, decided_by_identity, redacted_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    journal.forEach((e, i) => insert.run(e.seq, e.id, `source/mail:<decoy${String(i)}@example.org>`, e.category, e.decidedBy, e.decidedByIdentity, e.redactedAt));
  });
}

/** Attacks of the review, each building the plaintext of a forged copy. */
const ATTACKS: readonly (readonly [name: string, build: (s: Scene) => string])[] = [
  ["A: the journal's ids on decoy targets", decoys],
  ["B: a trigger that swallows the tombstones", (s) => forge(s.oldPlain, (db) => db.exec(SWALLOW))],
  ["V0: a plain rollback", (s) => s.oldPlain],
  ["V1: the trigger, with a real floor", (s) => { s.live.ops.recordVerify("acme", { ok: true, result: {}, counts: FLOOR }); return forge(s.oldPlain, (db) => db.exec(SWALLOW)); }],
  ["V2: the trigger, a real floor and hidden append-only triggers", (s) => { s.live.ops.recordVerify("acme", { ok: true, result: {}, counts: FLOOR }); return forge(s.oldPlain, (db) => { db.exec(SWALLOW); hideAppendOnly(db); }); }],
  ["V3: a whole file without any old plaintext", (s) => {
    s.live.ops.recordVerify("acme", { ok: true, result: {}, counts: FLOOR });
    const own = liveStores(tempDir(), s.backup);
    own.scopes.create("acme");
    seedCanary(own.scopes.open("acme"), s.word);
    const authored = join(tempDir(), "authored.sqlite");
    own.scopes.open("acme").prepare("VACUUM INTO ?").run(authored);
    return forge(authored, (db) => { db.exec(SWALLOW); hideAppendOnly(db); });
  }],
];

describe("a real copy keeps working (the control of every attack below)", () => {
  it("the newest pair passes restore, verify and probe, and holds no canary", async () => {
    const s = await scene();
    const { report, to } = await restore(s);
    expect(failures(report)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.warnings).toEqual([]);
    expect(filesHolding(dirname(to), s.word)).toEqual([]);
    expect(readdirSync(dirname(to))).toEqual(["restored.sqlite"]);
    const verified = await verifyBackups(probeDeps(s), ["acme"]);
    expect(verified.scopes[0]?.sources[1]?.checks).toContainEqual({ check: "copy-current", ok: true });
    expect(verified.ok).toBe(true);
    expect((await probeBackups(probeDeps(s), ["acme"])).ok).toBe(true);
  });

  it("an older pair with a valid MAC is still brought to the journal (the required proof)", async () => {
    const s = await scene();
    placePair(s, s.older);
    const { report, to } = await restore(s);
    expect(failures(report)).toEqual([]);
    expect(report.journal.applied).toBe(CANARY_TARGETS.length);
    expect(report.warnings).toEqual(["this copy is not the newest one backup run recorded: an older state, or the file was replaced"]);
    expect(filesHolding(dirname(to), s.word)).toEqual([]);
    const restored = openConnection(to, { mustExist: true });
    expect(restored.prepare("SELECT count(*) AS n FROM redaction").get()).toEqual({ n: CANARY_TARGETS.length });
    restored.close();
  });

  it("each run leaves a .mac of one line that names the key", async () => {
    const s = await scene();
    const key = s.live.ops.currentKey("acme")?.keyId ?? "";
    expect(readFileSync(macPath(ageOf(s)), "utf8")).toMatch(new RegExp(`^${key} [0-9a-f]{64}\\n$`));
    expect(readFileSync(macPath(opsCopyPath(s.directory)), "utf8")).toMatch(/^k[0-9a-f]{12} [0-9a-f]{64}\n$/);
    expect(statSync(macPath(ageOf(s))).mode & 0o777).toBe(0o600);
  });
});

describe("a copy without the proof of origin", () => {
  it.each(ATTACKS)("%s: copy-unauthenticated, nothing linked", async (_name, build) => {
    const s = await scene();
    await placeForged(s, build(s));
    const { report } = await restore(s);
    expect(failures(report)).toEqual(["fetch-copy: copy-unauthenticated"]);
    expect(report.to).toBeNull();
    const verified = await verifyBackups(probeDeps(s), ["acme"]);
    expect(failures({ checks: verified.scopes[0]?.sources[1]?.checks ?? [] })).toEqual(["fetch-copy: copy-unauthenticated"]);
    const probed = await probeBackups(probeDeps(s), ["acme"]);
    expect(failures({ checks: probed.scopes[0]?.checks ?? [] })).toEqual(["fetch-copy: copy-unauthenticated"]);
  });

  it.each<readonly [string, (s: Scene) => Promise<void> | void]>([
    ["a flipped bit in the MAC", (s) => {
      const text = readFileSync(macPath(ageOf(s)), "utf8");
      writeFileSync(macPath(ageOf(s)), `${text.slice(0, -2)}${text.at(-2) === "0" ? "1" : "0"}\n`);
    }],
    ["a flipped bit in the ciphertext (V4)", (s) => {
      const bytes = readFileSync(ageOf(s));
      bytes[bytes.length - 100] = (bytes[bytes.length - 100] ?? 0) ^ 1;
      writeFileSync(ageOf(s), bytes);
    }],
    ["no .mac", (s) => { rmSync(macPath(ageOf(s))); }],
    ["a .mac that is a folder", (s) => { rmSync(macPath(ageOf(s))); mkdirSync(macPath(ageOf(s))); }],
    ["a .mac of another form", (s) => { writeFileSync(macPath(ageOf(s)), "not a mac\n"); }],
    ["a .mac too large to be one", (s) => { writeFileSync(macPath(ageOf(s)), `${readFileSync(macPath(ageOf(s)), "utf8")}${"x".repeat(1024)}\n`); }],
    ["the MAC of a foreign key under its own id", async (s) => {
      const foreign = await generateKey();
      writeFileSync(macPath(ageOf(s)), `${await macLine(ageOf(s), foreign)}\n`);
    }],
    ["the MAC of a foreign key under the real id", async (s) => {
      const foreign = await generateKey();
      writeFileSync(macPath(ageOf(s)), `${s.live.ops.currentKey("acme")?.keyId ?? ""} ${(await macLine(ageOf(s), foreign)).split(" ")[1] ?? ""}\n`);
    }],
  ])("%s: copy-unauthenticated, and the real pair still passes", async (_name, spoil) => {
    const s = await scene();
    await spoil(s);
    expect(failures((await restore(s)).report)).toEqual(["fetch-copy: copy-unauthenticated"]);
    rmSync(macPath(ageOf(s)), { recursive: true, force: true });
    placePair(s, s.newest);
    expect((await restore(s)).report.ok).toBe(true);
  });

  it("a discarded key proves nothing, even with its file left behind; restore reads the discard from ops.sqlite", async () => {
    const s = await scene();
    const old = s.live.ops.currentKey("acme")?.keyId ?? "";
    const next = await addKey(s.keyDir, "acme");
    s.live.ops.rotateKey({ scope: "acme", keyId: next.keyId, recipient: next.recipient });
    expect((await restore(s, { identities: await s.keyDir.load("acme") })).report.ok).toBe(true);
    s.live.ops.discardKey("acme", old);
    expect(s.keyDir.present("acme", old)).toBe(true);
    const fromFile = discardedKeyIds([join(s.live.dataDir, "ops.sqlite")], "acme");
    expect(fromFile).toEqual(new Set([old]));
    expect(failures((await restore(s, { identities: await s.keyDir.load("acme", fromFile) })).report)).toEqual(["fetch-copy: copy-unauthenticated"]);
    expect(failures((await restore(s)).report)).toEqual(["fetch-copy: copy-unauthenticated"]);
  });

  it("a .mac that proves a file no identity opens is copy-undecryptable", async () => {
    const s = await scene();
    rmSync(ageOf(s));
    await encryptFile(s.oldPlain, ageOf(s), (await generateKey()).recipient);
    await signCopy(ageOf(s), s.live.ops, "acme");
    expect(failures((await restore(s)).report)).toEqual(["fetch-copy: copy-undecryptable"]);
  });

  it("a forged ops copy is not read: the restore says so and goes on", async () => {
    const s = await scene();
    const opsIdentities = await s.keyDir.load(INSTANCE_KEY);
    expect((await restore(s, { opsIdentities })).report.warnings).toEqual([]);
    rmSync(macPath(opsCopyPath(s.directory)));
    const { report } = await restore(s, { opsIdentities });
    expect(report.ok).toBe(true);
    expect(report.warnings).toEqual(["the newest ops copy was not read: copy-unauthenticated"]);
  });
});

describe("a swap of the temporary file during a run (docs/redaction.md section 8, step 5)", () => {
  /** Holds no key, no access to the data dir: a copy to the public recipient and write access to the directory. */
  async function forgedCopy(s: Scene): Promise<string> {
    const forged = join(tempDir(), "forged.age");
    await encryptFile(s.oldPlain, forged, s.live.ops.currentKey("acme")?.recipient ?? "");
    return forged;
  }

  it("right before the rename: the MAC and the recorded hash stay those of the real bytes", async () => {
    const s = await scene();
    const forged = await forgedCopy(s);
    crash.swap = { to: /acme\.sqlite\.age$/, bytes: readFileSync(forged) };
    const answer = await run(s);
    crash.swap = null;
    const swapped = await fileSha256(forged);
    expect(await fileSha256(ageOf(s))).toBe(swapped);
    expect(answer.scopes[0]?.sha256).not.toBe(swapped);
    expect(s.live.ops.getBackupState("acme")?.lastCopySha256).not.toBe(swapped);
    expect(failures((await restore(s)).report)).toEqual(["fetch-copy: copy-unauthenticated"]);
  });

  it("while it is being written, by a process of its own: what lands is never signed", async () => {
    const s = await scene();
    const forged = await forgedCopy(s);
    const swapper = `
      const { readdirSync, renameSync, copyFileSync } = require("node:fs");
      const { join } = require("node:path");
      const [dir, forged] = process.argv.slice(1);
      const stash = join(dir, ".stash-" + process.pid);
      copyFileSync(forged, stash);
      console.log("ready");
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        for (const name of readdirSync(dir)) {
          if (/^\\.acme\\.sqlite\\.age\\.tmp-/.test(name)) {
            renameSync(stash, join(dir, name));
            process.exit(0);
          }
        }
      }
      process.exit(2);`;
    const child = spawn(process.execPath, ["-e", swapper, join(s.directory, "scopes"), forged], { stdio: ["ignore", "pipe", "inherit"] });
    const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
    await new Promise<void>((resolve) => child.stdout.once("data", () => { resolve(); }));
    s.live.scopes.recordWrite("acme");
    await run(s);
    child.kill();
    await exited;
    // Only a swap that landed says anything; the old code signed it on nearly every run.
    if (await fileSha256(ageOf(s)) === await fileSha256(forged)) {
      expect(failures((await restore(s)).report)).toEqual(["fetch-copy: copy-unauthenticated"]);
      expect(s.live.ops.getBackupState("acme")?.lastCopySha256).not.toBe(await fileSha256(forged));
    }
  });
});

describe("groundnote restore --ops (docs/redaction.md section 8)", () => {
  const restoreOpsOf = async (s: Scene): Promise<{ report: Awaited<ReturnType<typeof restoreOps>> }> => {
    const to = join(tempDir("groundnote-restored-"), "ops.sqlite");
    const report = await restoreOps({ dataDir: s.live.dataDir, from: "copy", to, backup: s.backup, runner: UNUSED_RUNNER, identities: await s.keyDir.load(INSTANCE_KEY) });
    if (!report.ok) expect(readdirSync(dirname(to))).toEqual([]);
    return { report };
  };

  it("control: the authentic copy comes back, with every grant it held", async () => {
    const s = await scene();
    const grant = s.live.ops.createGrant({ kind: "person", auth: "email", identity: "real@example.org", scopes: ["acme"], rights: ["read"], label: "real" });
    expect((await run(s)).ok).toBe(true);
    const { report } = await restoreOpsOf(s);
    expect(failures(report)).toEqual([]);
    expect(report).toMatchObject({ ok: true, file: "ops.sqlite", from: "copy" });
    const dir = tempDir("groundnote-data-");
    copyFileSync(report.to ?? "", join(dir, "ops.sqlite"));
    const restored = OpsStore.open(dir, () => NOW);
    expect(restored.getGrant(grant.id)?.identity).toBe("real@example.org");
    restored.close();
  });

  it("a copy authored with a grant of its own, from the public recipient alone, is refused", async () => {
    const s = await scene();
    const attacker = tempDir("groundnote-attacker-");
    const own = OpsStore.open(attacker, () => NOW);
    own.createGrant({ kind: "person", auth: "email", identity: "attacker@example.org", scopes: ["acme"], rights: ["read", "propose", "decide", "redact"], label: "x" });
    own.close();
    const copy = opsCopyPath(s.directory);
    rmSync(copy);
    await encryptFile(join(attacker, "ops.sqlite"), copy, s.live.ops.currentKey(INSTANCE_KEY)?.recipient ?? "");
    const { report } = await restoreOpsOf(s);
    expect(failures(report)).toEqual(["fetch-copy: copy-unauthenticated"]);
  });

  it("a signed copy with a trigger of its own fails the schema compare, and names nothing out of the file", async () => {
    const s = await scene();
    const plain = join(tempDir(), "ops.sqlite");
    s.live.ops.db.prepare("VACUUM INTO ?").run(plain);
    forge(plain, (db) => db.exec(`CREATE TRIGGER "${s.word}" BEFORE INSERT ON redaction_log BEGIN SELECT RAISE(IGNORE); END;`));
    const copy = opsCopyPath(s.directory);
    rmSync(copy);
    await encryptFile(plain, copy, s.live.ops.currentKey(INSTANCE_KEY)?.recipient ?? "");
    await signCopy(copy, s.live.ops, INSTANCE_KEY);
    const { report } = await restoreOpsOf(s);
    expect(failures(report)).toEqual(["schema-expected: schema-unexpected: extra or changed: 1 trigger, 0 missing"]);
    expect(JSON.stringify(report)).not.toContain(s.word);
  });

  it("never overwrites, and never writes into scopes/", async () => {
    const s = await scene();
    const occupied = join(tempDir("groundnote-restored-"), "ops.sqlite");
    writeFileSync(occupied, "kept");
    const identities = await s.keyDir.load(INSTANCE_KEY);
    const input = { dataDir: s.live.dataDir, from: "copy" as const, backup: s.backup, runner: UNUSED_RUNNER, identities };
    await expect(restoreOps({ ...input, to: occupied })).rejects.toMatchObject({ code: "target-exists" });
    expect(readFileSync(occupied, "utf8")).toBe("kept");
    await expect(restoreOps({ ...input, to: join(s.live.dataDir, "ops.sqlite") })).rejects.toMatchObject({ code: "target-exists" });
    await expect(restoreOps({ ...input, to: join(s.directory, "r.sqlite") })).rejects.toMatchObject({ code: "target-in-backup-dir" });
    expect(readdirSync(s.directory).filter((name) => name.includes("restore"))).toEqual([]);
    await expect(restoreOps({ ...input, to: join(s.live.dataDir, "scopes", "ops.sqlite") })).rejects.toMatchObject({ code: "target-in-scopes-dir" });
  });

  const lostEntry = { id: "acme-t9000", scope: "acme", seq: 9000, target: "rule/acme-r9000", category: "other", decidedBy: "person:1", decidedByIdentity: "a@example.org", redactedAt: NOW.toISOString(), rotateRequested: false } as const;
  const opsInput = async (s: Scene): Promise<Parameters<typeof restoreOps>[0]> => ({ dataDir: s.live.dataDir, from: "copy", to: join(tempDir("groundnote-restored-"), "ops.sqlite"), backup: s.backup, runner: UNUSED_RUNNER, identities: await s.keyDir.load(INSTANCE_KEY) });
  const LACKS_ONE_ENTRY = "journal-newer: journal-not-newer: the copy lacks 1 journal entries and 0 key discards of the current state";

  it("a copy behind the live journal is journal-not-newer, and the flag turns that into a warning", async () => {
    const s = await scene();
    s.live.ops.adoptTombstones([lostEntry]);
    const input = await opsInput(s);
    const refused = await restoreOps(input);
    expect(failures(refused)).toEqual([LACKS_ONE_ENTRY]);
    expect(refused.to).toBeNull();
    expect(readdirSync(dirname(input.to))).toEqual([]);
    const accepted = await restoreOps({ ...input, acceptLostTombstones: true });
    expect(accepted.ok).toBe(true);
    expect(accepted.warnings).toContain("tombstones may be lost: no journal newer than the restored state");
  });

  it("without a live file --journal is the current state, and without either the check says there was nothing to compare", async () => {
    const s = await scene();
    s.live.ops.adoptTombstones([lostEntry]);
    const journal = join(tempDir(), "journal.sqlite");
    s.live.ops.db.prepare("VACUUM INTO ?").run(journal);
    const input = { ...(await opsInput(s)), dataDir: tempDir("groundnote-empty-") };
    expect(failures(await restoreOps({ ...input, journal }))).toEqual([LACKS_ONE_ENTRY]);
    const alone = await restoreOps(input);
    expect(alone.ok).toBe(true);
    expect(alone.checks.find((c) => c.check === "journal-newer")?.detail).toBe("no live ops.sqlite and no --journal: nothing to compare");
  });

  it("a copy that makes a discarded key usable again is journal-not-newer", async () => {
    const s = await scene();
    const old = s.live.ops.currentKeyId("acme") ?? "";
    const next = await addKey(s.keyDir, "acme");
    s.live.ops.rotateKey({ scope: "acme", keyId: next.keyId, recipient: next.recipient });
    s.live.ops.discardKey("acme", old);
    const input = await opsInput(s);
    expect(failures(await restoreOps(input))).toEqual(["journal-newer: journal-not-newer: the copy lacks 0 journal entries and 1 key discards of the current state"]);
    const accepted = await restoreOps({ ...input, acceptLostTombstones: true });
    expect(accepted.warnings).toContain("1 discarded keys count as usable again in this file: discard them again");
    expect(accepted.warnings).not.toContain("tombstones may be lost: no journal newer than the restored state");
  });

  it("a disabled grant active again in the copy is named by id, and blocks nothing", async () => {
    const s = await scene();
    const grant = s.live.ops.createGrant({ kind: "person", auth: "email", identity: "gone@example.org", scopes: ["acme"], rights: ["read"], label: "gone" });
    expect((await run(s)).ok).toBe(true);
    s.live.ops.disableGrant(grant.id);
    const report = await restoreOps(await opsInput(s));
    expect(report.ok).toBe(true);
    expect(report.warnings).toEqual([`disabled grants are active again: ${grant.id}`]);
    expect(JSON.stringify(report)).not.toContain("gone@example.org");
  });

  it("an unreadable current state closes the restore before anything is written", async () => {
    const s = await scene();
    const garbage = join(tempDir(), "garbage.sqlite");
    writeFileSync(garbage, "this is no database, and it stays no database".repeat(40));
    const input = await opsInput(s);
    await expect(restoreOps({ ...input, journal: garbage })).rejects.toMatchObject({ code: "journal-unreadable" });
    await expect(restoreOps({ ...input, journal: join(tempDir(), "absent.sqlite") })).rejects.toMatchObject({ code: "journal-unreadable" });
    const forged = join(tempDir(), "forged.sqlite");
    s.live.ops.db.prepare("VACUUM INTO ?").run(forged);
    forge(forged, (db) => db.exec("CREATE TABLE extra (x)"));
    await expect(restoreOps({ ...input, journal: forged })).rejects.toMatchObject({ code: "journal-unreadable" });
    expect(readdirSync(dirname(input.to))).toEqual([]);
  });

  it("discardedKeyIds never reads an unreadable file as no discard, and a file below version 5 as one without any", () => {
    const garbage = join(tempDir(), "garbage.sqlite");
    writeFileSync(garbage, "x".repeat(4096));
    expect(() => discardedKeyIds([garbage], "acme")).toThrow(RestoreRefused);
    const old = join(tempDir(), "v4.sqlite");
    const db = new Database(old);
    for (const migration of opsMigrations) if (migration.version <= 4) db.exec(migration.sql);
    db.prepare("INSERT INTO meta (singleton, schema_version, created_at) VALUES (1, 4, ?)").run(NOW.toISOString());
    db.close();
    expect(discardedKeyIds([old], "acme").size).toBe(0);
  });

  describe("the mode of what is linked", () => {
    /** What `litestream restore` leaves: the umask's mode, here the loosest usual one. */
    const placing = (source: string) => (_program: string, args: readonly string[]): { status: number; stderr: string } => {
      const out = args[args.indexOf("-o") + 1] ?? "";
      copyFileSync(source, out);
      chmodSync(out, 0o644);
      return { status: 0, stderr: "" };
    };

    it("restore --ops", async () => {
      const s = await scene();
      const plain = join(tempDir(), "replica.sqlite");
      s.live.ops.db.prepare("VACUUM INTO ?").run(plain);
      const report = await restoreOps({ ...(await opsInput(s)), from: "litestream", runner: placing(plain) });
      expect(report.ok).toBe(true);
      expect(statSync(report.to ?? "").mode & 0o777).toBe(0o600);
    });

    it("restore of a scope", async () => {
      const s = await scene();
      const plain = join(tempDir(), "replica.sqlite");
      s.live.scopes.open("acme").prepare("VACUUM INTO ?").run(plain);
      const { report } = await restore(s, { from: "litestream", runner: placing(plain) });
      expect(failures(report)).toEqual([]);
      expect(statSync(report.to ?? "").mode & 0o777).toBe(0o600);
    });
  });

  it("the schema of every released ops version passes", () => {
    for (const { version } of opsMigrations) {
      const path = join(tempDir(), `ops-${String(version)}.sqlite`);
      const db = new Database(path);
      for (const migration of opsMigrations) if (migration.version <= version) db.exec(migration.sql);
      db.prepare("INSERT INTO meta (singleton, schema_version, created_at) VALUES (1, ?, ?)").run(version, NOW.toISOString());
      db.close();
      expect(inspectOpsFile(path).filter((c) => !c.ok)).toEqual([]);
    }
  });
});

describe("the report names an ops copy that was not read", () => {
  const unread = async (s: Scene, opsIdentities?: Awaited<ReturnType<KeyDirectory["load"]>>): Promise<RestoreReport> => (await restore(s, { opsIdentities: opsIdentities ?? await s.keyDir.load(INSTANCE_KEY) })).report;

  it("control: read, the field is null and no warning stands", async () => {
    const report = await unread(await scene());
    expect(report).toMatchObject({ ok: true, ops_copy_unread: null, warnings: [] });
  });

  it("a missing copy", async () => {
    const s = await scene();
    rmSync(opsCopyPath(s.directory));
    expect(await unread(s)).toMatchObject({ ok: true, ops_copy_unread: "copy-missing", warnings: ["the newest ops copy was not read: copy-missing"] });
  });

  it("a plaintext copy, at the old path and under the new name", async () => {
    const s = await scene();
    const copy = opsCopyPath(s.directory);
    const plain = copy.slice(0, -".age".length);
    s.live.ops.db.prepare("VACUUM INTO ?").run(plain);
    copyFileSync(plain, copy);
    expect(await unread(s)).toMatchObject({ ops_copy_unread: "copy-not-encrypted", warnings: ["the newest ops copy was not read: copy-not-encrypted"] });
    rmSync(copy);
    expect(await unread(s)).toMatchObject({ ops_copy_unread: "copy-not-encrypted", warnings: ["the newest ops copy was not read: copy-not-encrypted"] });
  });

  it("no key, or a copy no key here opens", async () => {
    const s = await scene();
    expect(await unread(s, { ok: true, identities: [] })).toMatchObject({ ops_copy_unread: "key-missing" });
    const foreign = await generateKey();
    expect(await unread(s, { ok: true, identities: [foreign] })).toMatchObject({ ops_copy_unread: "copy-unauthenticated" });
  });

  it("a litestream backup has no ops copy to compare", async () => {
    const s = await scene();
    rmSync(opsCopyPath(s.directory));
    const report = await restoreScope({ dataDir: s.live.dataDir, scope: "acme", from: "copy", to: join(tempDir("groundnote-restored-"), "r.sqlite"), backup: LITESTREAM, runner: UNUSED_RUNNER, lexical: DEFAULT_OPTIONS, identities: await usableIdentities(s.keyDir, s.live.ops, "acme"), opsIdentities: await s.keyDir.load(INSTANCE_KEY) });
    expect(report.ops_copy_unread).toBeNull();
  });
});

describe("what lies in backup.directory cannot block the service (docs/redaction.md section 8)", () => {
  const fifo = (path: string): void => {
    rmSync(path, { force: true });
    execFileSync("mkfifo", [path]);
  };
  const detail = async (s: Scene): Promise<string | undefined> => (await run(s)).scopes[0]?.detail;

  it("a FIFO as the copy: the run names it, a restore refuses it", async () => {
    const s = await scene();
    fifo(ageOf(s));
    expect(await detail(s)).toBe("no-regression: previous copy unreadable: copy-not-regular");
    expect(failures((await restore(s)).report)).toEqual(["fetch-copy: copy-not-regular"]);
  });

  it("a FIFO as the .mac proves nothing", async () => {
    const s = await scene();
    fifo(macPath(ageOf(s)));
    expect(failures((await restore(s)).report)).toEqual(["fetch-copy: copy-unauthenticated"]);
    expect(await detail(s)).toBe("no-regression: previous copy unreadable: copy-unauthenticated");
  });

  it("a FIFO as the ops copy: the restore goes on and names it", async () => {
    const s = await scene();
    fifo(opsCopyPath(s.directory));
    const { report } = await restore(s, { opsIdentities: await s.keyDir.load(INSTANCE_KEY) });
    expect(report).toMatchObject({ ok: true, ops_copy_unread: "copy-not-regular", warnings: ["the newest ops copy was not read: copy-not-regular"] });
  });

  it("a FIFO, and a link, at the old plaintext path", async () => {
    const s = await scene();
    rmSync(ageOf(s));
    const plain = ageOf(s).slice(0, -".age".length);
    fifo(plain);
    expect(await detail(s)).toBe("no-regression: previous copy unreadable: copy-not-regular");
    rmSync(plain);
    symlinkSync(s.oldPlain, plain);
    expect(await detail(s)).toBe("no-regression: previous copy unreadable: copy-not-regular");
  });

  it("a link as the copy is no copy", async () => {
    const s = await scene();
    const elsewhere = join(tempDir(), "elsewhere.age");
    copyFileSync(ageOf(s), elsewhere);
    rmSync(ageOf(s));
    symlinkSync(elsewhere, ageOf(s));
    expect(failures((await restore(s)).report)).toEqual(["fetch-copy: copy-not-regular"]);
  });

  const hanging: [string, string][] = [
    ["a recursive view with a trigger that looks append-only", `
      CREATE VIEW v AS WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT n FROM c;
      CREATE TRIGGER t INSTEAD OF DELETE ON v BEGIN SELECT 'append-only' /* before delete */; END;`],
    ["a trigger that only names it in a comment, on a table", `
      CREATE TRIGGER t2 AFTER INSERT ON rule BEGIN SELECT 'append-only' /* before delete */; END;`],
  ];
  it.each(hanging)("%s at the old plaintext path is not read at all", async (_name, sql) => {
    const s = await scene();
    rmSync(ageOf(s));
    rmSync(macPath(ageOf(s)));
    const plain = forge(s.oldPlain, (db) => db.exec(sql));
    copyFileSync(plain, ageOf(s).slice(0, -".age".length));
    expect(await detail(s)).toBe("no-regression: previous copy unreadable: schema-unexpected");
  });

  it("appendOnlyTables counts tables only", async () => {
    const s = await scene();
    const db = openConnection(s.oldPlain, { mustExist: true });
    const before = appendOnlyTables(db);
    expect(before.length).toBeGreaterThan(0);
    db.exec(hanging[0]?.[1] ?? "");
    expect(appendOnlyTables(db)).toEqual(before);
    db.close();
  });

  it("control: a plaintext copy of the upgrade case still counts as the previous copy", async () => {
    const s = await scene();
    rmSync(ageOf(s));
    rmSync(macPath(ageOf(s)));
    const plain = ageOf(s).slice(0, -".age".length);
    s.live.scopes.open("acme").prepare("VACUUM INTO ?").run(plain);
    const answer = await run(s);
    expect(answer.scopes[0]).toMatchObject({ ok: true, detail: `plaintext copy left: delete ${plain} by hand` });
    expect(existsSync(plain)).toBe(true);
  });
});

describe("a folder swapped during the run (docs/redaction.md section 8)", () => {
  const swapped = async (s: Awaited<ReturnType<typeof scene>>, after: RegExp): Promise<Awaited<ReturnType<typeof run>>> => {
    const folder = join(s.directory, "scopes");
    const live = dirname(s.live.scopes.path("acme"));
    s.live.scopes.recordWrite("acme");
    crash.after = {
      to: after,
      then: () => {
        renameSync(folder, `${folder}.real`);
        symlinkSync(live, folder);
      },
    };
    return run(s);
  };

  it.each([
    ["after the rename of the .age", /acme\.sqlite\.age$/],
    ["before it, after the first .mac", /acme\.sqlite\.age\.mac$/],
  ])("%s: the live file stays, nothing lands beside it, and the item fails", async (_name, after) => {
    const s = await scene();
    const live = s.live.scopes.path("acme");
    const before = readdirSync(dirname(live)).sort();
    const answer = await swapped(s, after);
    expect(existsSync(live)).toBe(true);
    expect(readdirSync(dirname(live)).sort()).toEqual(before);
    expect(answer.ok).toBe(false);
    expect(answer.scopes[0]).toMatchObject({ ok: false, detail: `${join(s.directory, "scopes")} changed during the run` });
    expect(s.live.scopes.open("acme").prepare("SELECT count(*) FROM rule").pluck().get()).toBeGreaterThan(0);
  });

  it("a plaintext copy is only named, so no swap can turn the removal on the live file", async () => {
    const s = await scene();
    const plain = ageOf(s).slice(0, -".age".length);
    s.live.scopes.open("acme").prepare("VACUUM INTO ?").run(plain);
    s.live.scopes.recordWrite("acme");
    const answer = await run(s);
    expect(answer.scopes[0]).toMatchObject({ ok: true, detail: `plaintext copy left: delete ${plain} by hand` });
    expect(existsSync(plain)).toBe(true);
  });
});

describe("a crash cannot invalidate a copy", () => {
  it("between the .mac and the rename of the .age: the old copy stays provable, and the next run cleans up", async () => {
    const s = await scene();
    s.live.scopes.recordWrite("acme");
    crash.before = /acme\.sqlite\.age$/;
    const answer = await run(s);
    crash.before = null;
    expect(answer.scopes[0]).toMatchObject({ ok: false, detail: "simulated crash before this rename" });
    expect(readFileSync(ageOf(s)).equals(s.newest.age)).toBe(true);
    expect(readFileSync(macPath(ageOf(s)), "utf8").trimEnd().split("\n")).toHaveLength(2);
    expect((await restore(s)).report.ok).toBe(true);
    expect((await verifyBackups(probeDeps(s), ["acme"])).ok).toBe(true);
    expect((await run(s)).ok).toBe(true);
    expect(readFileSync(macPath(ageOf(s)), "utf8").trimEnd().split("\n")).toHaveLength(1);
    expect((await restore(s)).report.ok).toBe(true);
  });

  it("after the rename of the .age and before the last .mac: the new copy is provable, and verify names the gap until the next run", async () => {
    const s = await scene();
    crash.before = /acme\.sqlite\.age\.sha256$/;
    const answer = await run(s);
    crash.before = null;
    expect(answer.scopes[0]?.ok).toBe(false);
    expect(readFileSync(ageOf(s)).equals(s.newest.age)).toBe(false);
    expect(readFileSync(macPath(ageOf(s)), "utf8").trimEnd().split("\n")).toHaveLength(2);
    const { report } = await restore(s);
    expect(report.ok).toBe(true);
    expect(report.warnings).toHaveLength(1);
    const verified = await verifyBackups(probeDeps(s), ["acme"]);
    expect(failures({ checks: verified.scopes[0]?.sources[1]?.checks ?? [] })).toEqual(["copy-current: copy-replaced: the newest copy is not the one backup run recorded"]);
    expect((await run(s)).ok).toBe(true);
    expect((await verifyBackups(probeDeps(s), ["acme"])).ok).toBe(true);
  });
});

describe("last_copy_sha256 is compared (only backup run writes to the target)", () => {
  it("an authentic older pair fails verify and probe with copy-replaced, and a new run heals it", async () => {
    const s = await scene();
    placePair(s, s.older);
    const verified = await verifyBackups(probeDeps(s), ["acme"]);
    expect(failures({ checks: verified.scopes[0]?.sources[1]?.checks ?? [] })).toEqual(["copy-current: copy-replaced: the newest copy is not the one backup run recorded"]);
    const probed = await probeBackups(probeDeps(s), ["acme"]);
    expect(failures({ checks: probed.scopes[0]?.checks ?? [] })).toEqual(["copy-current: copy-replaced: the newest copy is not the one backup run recorded"]);
    expect((await run(s)).ok).toBe(true);
    expect((await verifyBackups(probeDeps(s), ["acme"])).ok).toBe(true);
  });
});

describe("the size of a copy is known before it is decrypted", () => {
  it("a .age above the limit is backup-too-large, one at its limit passes", async () => {
    const s = await scene();
    const plain = statSync(await unseal(ageOf(s), s.keyDir, "acme")).size;
    expect(statSync(ageOf(s)).size).toBeLessThanOrEqual(ageFileLimit(plain));
    expect((await restore(s, { backup: copyBackup(s.directory, plain) })).report.ok).toBe(true);
    expect(failures((await restore(s, { backup: copyBackup(s.directory, 1) })).report)).toEqual(["fetch-copy: backup-too-large"]);
  });
});

describe("the schema of a copy (also where no .mac exists: a key holder or a Litestream bucket)", () => {
  const holder = async (s: Scene, plain: string): Promise<void> => {
    await placeForged(s, plain);
    await signCopy(ageOf(s), s.live.ops, "acme");
  };

  it.each(ATTACKS.filter(([name]) => !name.startsWith("A") && !name.startsWith("V0")))("%s: schema-expected, nothing linked", async (_name, build) => {
    const s = await scene();
    await holder(s, build(s));
    const { report } = await restore(s);
    expect(failures(report)).toEqual([expect.stringContaining("schema-expected: schema-unexpected")]);
    expect(report.journal.applied).toBe(0);
    expect(report.to).toBeNull();
  });

  it("a replica with a forged trigger is refused too, an authentic old one is brought to the journal", async () => {
    const s = await scene();
    const litestream = (plain: string): Partial<RestoreInput> => ({
      from: "litestream",
      backup: LITESTREAM,
      runner: (_program, args) => {
        copyFileSync(plain, args[2] ?? "");
        return { status: 0, stderr: "" };
      },
    });
    const authentic = join(tempDir(), "authentic.sqlite");
    copyFileSync(s.oldPlain, authentic);
    const { report, to } = await restore(s, litestream(authentic));
    expect(failures(report)).toEqual([]);
    expect(filesHolding(dirname(to), s.word)).toEqual([]);
    forge(s.oldPlain, (db) => db.exec(SWALLOW));
    expect(failures((await restore(s, litestream(s.oldPlain))).report)).toEqual([expect.stringContaining("schema-expected: schema-unexpected")]);
  });

  it.each<readonly [string, string]>([
    ["a trigger that never ends", "CREATE TRIGGER forged_loop AFTER INSERT ON redaction BEGIN UPDATE meta SET created_at = created_at; END; CREATE TRIGGER forged_loop_2 AFTER UPDATE ON meta BEGIN UPDATE meta SET created_at = created_at; END;"],
    ["an extra view", "CREATE VIEW forged_view AS SELECT 1;"],
    ["an extra index", "CREATE INDEX forged_index ON meta(scope);"],
    ["an extra table", "CREATE TABLE forged_table (x);"],
    ["a table that is gone", "DROP TABLE redaction_seal;"],
    ["a changed trigger", "DROP TRIGGER meta_fixed; CREATE TRIGGER meta_fixed BEFORE UPDATE ON meta BEGIN SELECT 1; END;"],
  ])("%s: replayIntoCopy refuses it before the writing open, the file stays as it was", async (_name, sql) => {
    const s = await scene();
    forge(s.oldPlain, (db) => db.exec(sql));
    const before = readFileSync(s.oldPlain);
    expect(() => replayIntoCopy(s.oldPlain, s.live.ops.redactionJournal("acme"), { lexical: DEFAULT_OPTIONS, dataDir: s.live.dataDir })).toThrow(CopySchemaUnexpected);
    expect(readFileSync(s.oldPlain).equals(before)).toBe(true);
    expect(existsSync(`${s.oldPlain}-wal`) ? statSync(`${s.oldPlain}-wal`).size : 0).toBe(0);
  });

  it("the report counts by type and names nothing out of the file", async () => {
    const s = await scene();
    forge(s.oldPlain, (db) => db.exec(`${SWALLOW} CREATE VIEW "${s.word}" AS SELECT 1;`));
    const problem = copySchemaProblemOf(s.oldPlain) ?? "";
    expect(problem).toContain("schema-unexpected");
    expect(problem).toContain("1 trigger");
    expect(problem).toContain("1 view");
    expect(problem).not.toContain(s.word);
    expect(problem).not.toContain("forged_swallow");
  });

  function copyAtVersion(version: number, name: string): string {
    const path = join(tempDir(), name);
    const db = new Database(path);
    for (const migration of scopeMigrations) {
      if (migration.version > version) continue;
      if (migration.build !== undefined) db.exec(migration.build(db));
      db.exec(migration.sql);
    }
    db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(version, NOW.toISOString());
    db.close();
    return path;
  }

  it("control: a real copy of every schema_version passes", () => {
    // Phase 1 up to 11 without a gap; each package of phase 2 appends its own block, unused numbers allowed.
    const versions = scopeMigrations.map((migration) => migration.version);
    expect(versions.slice(0, 11)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(versions).toEqual([...new Set(versions)].sort((a, b) => a - b));
    // One file migrated step by step, copied after each step: building every version from scratch grew with the square of
    // the migrations and passed the hang guard of 60 s on a slower runner.
    const dir = tempDir();
    const growing = new Database(join(dir, "growing.sqlite"));
    for (const migration of scopeMigrations) {
      if (migration.build !== undefined) growing.exec(migration.build(growing));
      growing.exec(migration.sql);
      const path = join(dir, `v${String(migration.version)}.sqlite`);
      growing.prepare("VACUUM INTO ?").run(path);
      const copy = new Database(path);
      copy.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(migration.version, NOW.toISOString());
      copy.close();
      expect(copySchemaProblemOf(path), `version ${String(migration.version)}`).toBeNull();
    }
    growing.close();
  });

  it("a file below version 3 holding the lexical tables is refused: no release wrote one, and its replay could not run", () => {
    const path = copyAtVersion(2, "old-version.sqlite");
    const db = new Database(path);
    db.exec(LEXICAL_SCHEMA);
    db.close();
    expect(copySchemaProblemOf(path)).toContain("schema-unexpected");
  });

  /** An entry of `sqlite_master` the parser takes for what its SQL says, whatever its `type` column holds. */
  function masterRow(db: Database.Database, type: string, name: string, table: string, sql: string | null, rootpage = 0): void {
    db.unsafeMode(true);
    db.pragma("writable_schema = ON");
    db.prepare("INSERT INTO sqlite_master (type, name, tbl_name, rootpage, sql) VALUES (?, ?, ?, ?, ?)").run(type, name, table, rootpage, sql);
    db.pragma("writable_schema = OFF");
    db.unsafeMode(false);
  }
  const swallowNamed = (name: string): string => `CREATE TRIGGER ${name} BEFORE INSERT ON redaction BEGIN SELECT RAISE(IGNORE); END`;

  it.each<[string, (db: Database.Database) => void, string]>([
    ["a table with an extra column", (db) => db.exec("ALTER TABLE rule_version ADD COLUMN shadow TEXT DEFAULT 'x'"), "1 table"],
    ["a table with a generated column", (db) => db.exec("ALTER TABLE rule_version ADD COLUMN g TEXT GENERATED ALWAYS AS (statement) VIRTUAL"), "1 table"],
    ["a table under a lexical name at the newest version", (db) => db.exec("CREATE TABLE lex_meta_9 (x); INSERT INTO lex_meta_9 VALUES ('kept')"), "1 table"],
    ["an index under a lexical name", (db) => db.exec("CREATE INDEX lex_doc_9 ON rule_version(statement)"), "1 index"],
    ["a trigger with type TRIGGER under a lexical name", (db) => { masterRow(db, "TRIGGER", "lex_meta_9", "redaction", swallowNamed("lex_meta_9")); }, "1 other"],
    ["a view with type VIEW under a lexical name", (db) => { masterRow(db, "VIEW", "lex_meta_8", "lex_meta_8", "CREATE VIEW lex_meta_8 AS SELECT 1"); }, "1 other"],
    ["free text in type", (db) => { masterRow(db, "attacker text", "sqlite_autoindex_rule_1", "rule", null, 2); }, "1 other"],
  ])("%s is refused", async (_name, change, named) => {
    const s = await scene();
    forge(s.oldPlain, change);
    const problem = copySchemaProblemOf(s.oldPlain) ?? "";
    expect(problem).toContain("schema-unexpected");
    expect(problem).toContain(named);
    expect(problem).not.toContain("attacker");
    expect(problem).not.toContain("TRIGGER");
  });

  it("a trigger with type TRIGGER never fires in a replay", async () => {
    const s = await scene();
    forge(s.oldPlain, (db) => {
      db.exec("CREATE TABLE lex_meta_7 (x)");
      masterRow(db, "TRIGGER", "lex_meta_9", "redaction", "CREATE TRIGGER lex_meta_9 AFTER INSERT ON redaction BEGIN INSERT INTO lex_meta_7 VALUES (new.decided_by_identity); END");
    });
    expect(() => replayIntoCopy(s.oldPlain, s.live.ops.redactionJournal("acme"), { lexical: DEFAULT_OPTIONS, dataDir: s.live.dataDir })).toThrow(CopySchemaUnexpected);
    const db = new Database(s.oldPlain, { readonly: true });
    expect(db.prepare("SELECT count(*) FROM lex_meta_7").pluck().get()).toBe(0);
    db.close();
  });

  it("a schema_version the code does not know is refused", async () => {
    const s = await scene();
    forge(s.oldPlain, (db) => db.exec("DROP TRIGGER meta_fixed; UPDATE meta SET schema_version = 99;"));
    expect(copySchemaProblemOf(s.oldPlain)).toBe("schema-unexpected: unknown schema_version");
  });

  it("untrusted handles check the cell size", async () => {
    const s = await scene();
    const db = openUntrusted(s.oldPlain);
    expect(db.pragma("cell_size_check", { simple: true })).toBe(1);
    db.close();
  });
});

describe("a tombstone is its id and its target", () => {
  it("a copy with the journal's ids on decoy targets fails journal-newer, and with the flag tombstones-applied", async () => {
    const s = await scene();
    await placeForged(s, decoys(s));
    await signCopy(ageOf(s), s.live.ops, "acme");
    const refused = (await restore(s)).report;
    expect(failures(refused)).toEqual([`journal-newer: journal-not-newer: lacks ${String(CANARY_TARGETS.length)} tombstones of the copy and 0 entries of the newest ops copy`]);
    const accepted = (await restore(s, { acceptLostTombstones: true })).report;
    expect(failures(accepted)).toEqual([`tombstones-applied: tombstone-conflict: ${String(CANARY_TARGETS.length)} journal ids stand on another target in the file`]);
    expect(accepted.to).toBeNull();
  });

  it("verify and probe name it as tombstones-subset", async () => {
    const s = await scene();
    await placeForged(s, decoys(s));
    await signCopy(ageOf(s), s.live.ops, "acme");
    s.live.ops.recordBackup("acme", NOW.toISOString(), { keyId: s.live.ops.currentKey("acme")?.keyId ?? "", sha256: await fileSha256(ageOf(s)) });
    const verified = await verifyBackups(probeDeps(s), ["acme"]);
    expect(failures({ checks: verified.scopes[0]?.sources[1]?.checks ?? [] })).toEqual([`tombstones-subset: ${String(CANARY_TARGETS.length)} tombstones are not in the journal`]);
  });

  it("the facts behind doctor's redaction-journal show both sides of a decoy", async () => {
    const s = await scene();
    const clean = openConnection(s.live.scopes.path("acme"), { mustExist: true });
    expect(redactionFacts(s.live.ops, "acme", clean, probeDeps(s).backup)).toMatchObject({ journal_only: [], file_only: [] });
    clean.close();
    const db = openConnection(decoys(s), { mustExist: true });
    const facts = redactionFacts(s.live.ops, "acme", db, probeDeps(s).backup);
    db.close();
    expect(facts.journal_only).toHaveLength(CANARY_TARGETS.length);
    expect(facts.file_only).toEqual(facts.journal_only);
  });

  it.each<readonly [string, (s: Scene) => string]>([
    ["decoys (way A)", decoys],
    ["a swallowing trigger (way B)", (s) => forge(s.oldPlain, (db) => db.exec(SWALLOW))],
  ])("%s in a live file locks the scope; the control opens", async (_name, build) => {
    const s = await scene();
    expect(s.live.scopes.lockReason("acme")).toBeUndefined();
    const forged = build(s);
    s.live.scopes.close();
    const path = s.live.scopes.path("acme");
    for (const suffix of ["-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
    copyFileSync(forged, path);
    const again = liveStores(s.live.dataDir, s.backup);
    expect(() => again.scopes.open("acme")).toThrow();
    expect(again.scopes.lockReason("acme")).toBe("redaction-replay-failed");
  });

  it("residue looks at the journal's targets too, also where the file holds no tombstone", async () => {
    const s = await scene();
    const db = openConnection(s.oldPlain, { mustExist: true });
    expect(residue(db)).toEqual([]);
    expect(residue(db, CANARY_TARGETS).length).toBeGreaterThan(0);
    db.close();
  });

  it("lex_tri holds the quote too: residue finds it there, and not on a clean file", async () => {
    const word = canaryWord();
    const backup = copyBackup(realpathSync(tempDir("groundnote-copy-")));
    const live = liveStores(tempDir(), backup, WITH_TRIGRAMS);
    live.scopes.create("acme");
    const db = live.scopes.open("acme");
    seedCanary(db, word, WITH_TRIGRAMS);
    await redact(redactDeps(live, backup, WITH_TRIGRAMS), { ...REQUEST, targets: [`source/${MAIL}`] });
    expect(residue(db)).toEqual([]);
    expect((db.prepare("SELECT count(*) AS n FROM lex_tri").get() as { n: number }).n).toBeGreaterThan(0);
    db.prepare("UPDATE lex_tri SET body = body || ?").run(word);
    expect(residue(db).map((hit) => hit.place)).toContain("lex_tri.quote");
  });
});

describe("the plaintext of a restore", () => {
  it("lies in a private folder next to the target, and goes on a signal", async () => {
    const s = await scene();
    const seen: { folder: string; mode: number; left: boolean }[] = [];
    const keep = (): void => undefined;
    const listeners = process.listenerCount("SIGINT");
    process.on("SIGTERM", keep);
    cleanups.push(() => process.off("SIGTERM", keep));
    const { report, to } = await restore(s, {
      from: "litestream",
      backup: LITESTREAM,
      runner: (_program, args) => {
        const out = args[2] ?? "";
        writeFileSync(out, "plaintext");
        const folder = dirname(out);
        const mode = statSync(folder).mode & 0o777;
        process.emit("SIGTERM", "SIGTERM");
        seen.push({ folder, mode, left: existsSync(folder) });
        return { status: 1, stderr: "" };
      },
    });
    expect(report.ok).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.mode).toBe(0o700);
    expect(seen[0]?.left).toBe(false);
    expect(dirname(seen[0]?.folder ?? "")).toBe(realpathSync(dirname(to)));
    expect(basename(seen[0]?.folder ?? "")).toMatch(/^\.restored\.sqlite\.restore-/);
    expect(process.listenerCount("SIGINT")).toBe(listeners);
  });

  it("leaves nothing behind on a failure", async () => {
    const s = await scene();
    rmSync(macPath(ageOf(s)));
    const { report, to } = await restore(s);
    expect(report.ok).toBe(false);
    expect(readdirSync(dirname(to))).toEqual([]);
  });

  it("refuses the export directory of either backup kind, and a folder beside it passes", () => {
    const root = realpathSync(tempDir("groundnote-parent-"));
    const exports = join(root, "exports");
    mkdirSync(join(exports, "acme"), { recursive: true, mode: 0o700 });
    const beside = join(root, "exports-2");
    mkdirSync(beside, { mode: 0o700 });
    const data = realpathSync(tempDir("groundnote-data-"));
    const copy: Backup = { kind: "copy", directory: "/nonexistent", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30, export_directory: exports };
    for (const backup of [copy, { ...LITESTREAM, export_directory: exports }]) {
      expect(() => resolveTarget(join(exports, "acme", "r.sqlite"), data, "acme", backup)).toThrow(expect.objectContaining({ code: "target-in-backup-dir" }) as Error);
      expect(() => resolveTarget(exports, data, "acme", backup)).toThrow(expect.objectContaining({ code: "target-in-backup-dir" }) as Error);
      expect(resolveTarget(join(beside, "r.sqlite"), data, "acme", backup)).toBe(join(beside, "r.sqlite"));
    }
  });

  it("refuses a parent that others could swap the folder in, and accepts a sticky one", () => {
    const parent = realpathSync(tempDir("groundnote-parent-"));
    const refused = (): unknown => {
      try {
        return resolveTarget(join(parent, "r.sqlite"), parent, "acme", LITESTREAM);
      } catch (error) {
        return error instanceof RestoreRefused ? error.code : error;
      }
    };
    expect(refused()).toBe(join(parent, "r.sqlite"));
    chmodSync(parent, 0o770);
    expect(refused()).toBe("target-dir-unsafe");
    chmodSync(parent, 0o707);
    expect(refused()).toBe("target-dir-unsafe");
    chmodSync(parent, 0o1777);
    expect(refused()).toBe(join(parent, "r.sqlite"));
    chmodSync(parent, 0o700);
  });
});
