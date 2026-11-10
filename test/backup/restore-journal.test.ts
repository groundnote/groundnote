import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { probeBackups, type ProbeDeps } from "../../src/backup/probe.js";
import { restoreScope, RestoreRefused, type RestoreInput, type RestoreReport } from "../../src/backup/restore.js";
import { vacuumInto } from "../../src/backup/snapshot.js";
import { verifyBackups } from "../../src/backup/verify.js";
import type { Config } from "../../src/config/file.js";
import { openConnection, type Db } from "../../src/db/connection.js";
import { INSTANCE_KEY, type KeyDirectory } from "../../src/keys/directory.js";
import { jsonLogger } from "../../src/log.js";
import { runCommand } from "../../src/ops/cli-run.js";
import type { CommandIo, OpsCall } from "../../src/ops/cli-io.js";
import { redact } from "../../src/redaction/redact.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { CANARY_TARGETS, canaryWord, filesHolding, seedCanary } from "../support/canary.js";
import { validConfig } from "../support/config.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";
import { keyedDirectory, seal } from "../support/keys.js";

const DEADMAN = "https://hc.example.org/ping/abc";
const LOST = "tombstones may be lost: no journal newer than the restored state";

interface World {
  stores: Stores;
  db: Db;
  word: string;
  keyDir: KeyDirectory;
  directory: string;
  backup: Extract<Config["backup"], { kind: "copy" }>;
  /** `ops.sqlite` from before the redaction: a journal without its tombstones. */
  olderJournal: string;
  /** `ops.sqlite` from after the redaction. */
  newerJournal: string;
}

/** A scope with the canary, a copy taken before the redaction (sealed in `directory`), then six tombstones. */
async function world(options: { copyAfter?: boolean; opsCopy?: boolean } = {}): Promise<World> {
  const stores = openStores(tempDir());
  stores.scopes.create("acme");
  const db = stores.scopes.open("acme");
  const word = canaryWord();
  seedCanary(db, word);
  stores.scopes.recordWrite("acme");
  const keyDir = await keyedDirectory(stores.ops, ["acme"]);
  const directory = realpathSync(tempDir("groundnote-copy-"));
  mkdirSync(join(directory, "scopes"), { mode: 0o700 });
  const backup: World["backup"] = { kind: "copy", directory, deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30 };
  const plain = join(directory, "scopes", "acme.sqlite");
  const olderJournal = join(tempDir(), "ops-older.sqlite");
  stores.ops.db.prepare("VACUUM INTO ?").run(olderJournal);
  if (options.copyAfter !== true) {
    db.prepare("VACUUM INTO ?").run(plain);
    await seal(plain, stores.ops, "acme");
  }
  await redact(
    { ops: stores.ops, scopes: stores.scopes, lexical: DEFAULT_OPTIONS, backup, log: jsonLogger(() => undefined, () => NOW), now: () => NOW },
    { scope: "acme", targets: CANARY_TARGETS, category: "erasure-request", rotateKey: false, decidedBy: "person:1", decidedByIdentity: "anna@example.org", channel: "approval", audit: () => undefined },
  );
  if (options.copyAfter === true) {
    db.prepare("VACUUM INTO ?").run(plain);
    await seal(plain, stores.ops, "acme");
  }
  const newerJournal = join(tempDir(), "ops-newer.sqlite");
  stores.ops.db.prepare("VACUUM INTO ?").run(newerJournal);
  if (options.opsCopy === true) {
    const opsPlain = join(directory, "ops.sqlite");
    stores.ops.db.prepare("VACUUM INTO ?").run(opsPlain);
    await seal(opsPlain, stores.ops, INSTANCE_KEY);
  }
  return { stores, db, word, keyDir, directory, backup, olderJournal, newerJournal };
}

async function restore(w: World, overrides: Partial<RestoreInput> = {}): Promise<{ report: RestoreReport; to: string }> {
  const to = join(tempDir("groundnote-restore-"), "acme.sqlite");
  const report = await restoreScope({
    dataDir: w.stores.dataDir,
    scope: "acme",
    from: "copy",
    to,
    backup: w.backup,
    runner: () => ({ status: 127, stderr: "not used" }),
    lexical: DEFAULT_OPTIONS,
    identities: await w.keyDir.load("acme"),
    opsIdentities: await w.keyDir.load(INSTANCE_KEY),
    ...overrides,
  });
  return { report, to };
}

const emptyDataDir = (): string => tempDir("groundnote-lost-");

function expectNothingLinked(report: RestoreReport, to: string): void {
  expect(report.ok).toBe(false);
  expect(report.to).toBeNull();
  expect(readdirSync(join(to, ".."))).toEqual([]);
}

function tombstones(path: string): number {
  const db = openConnection(path, { mustExist: true });
  try {
    return (db.prepare("SELECT count(*) AS n FROM redaction").get() as { n: number }).n;
  } finally {
    db.close();
  }
}

describe("which journal a restore uses (docs/redaction.md 7.2)", () => {
  it("the live journal by default: tombstones are applied without any opt-in, and the report names it", async () => {
    const w = await world();
    const { report, to } = await restore(w);
    expect(report.ok).toBe(true);
    expect(report.journal).toEqual({ path: join(w.stores.dataDir, "ops.sqlite"), entries: 7, applied: 7 });
    expect(report.checks.map((c) => c.check)).toEqual(expect.arrayContaining(["journal-newer", "tombstones-replayed", "tombstones-applied"]));
    expect(report.checks.find((c) => c.check === "tombstones-replayed")?.detail).toBe("7 replayed");
    expect(tombstones(to)).toBe(7);
    expect(filesHolding(join(to, ".."), w.word)).toEqual([]);
    closeStores(w.stores);
  });

  it("without any journal it refuses journal-not-newer, nothing linked, and exits through a failed journal-newer", async () => {
    const w = await world();
    const { report, to } = await restore(w, { dataDir: emptyDataDir() });
    expectNothingLinked(report, to);
    expect(report.checks.at(-1)).toEqual({ check: "journal-newer", ok: false, detail: "journal-not-newer: no journal" });
    expect(report.journal).toEqual({ path: null, entries: 0, applied: 0 });
    closeStores(w.stores);
  });

  it("a journal lacking a tombstone of the copy refuses the same way, naming the count and no target", async () => {
    const w = await world({ copyAfter: true });
    const { report, to } = await restore(w, { journal: w.olderJournal });
    expectNothingLinked(report, to);
    const check = report.checks.at(-1);
    expect(check).toMatchObject({ check: "journal-newer", ok: false });
    expect(check?.detail).toBe("journal-not-newer: lacks 7 tombstones of the copy and 0 entries of the newest ops copy");
    expect(JSON.stringify(report)).not.toContain("rule/");
    closeStores(w.stores);
  });

  it("a journal lacking an entry of the newest readable ops copy refuses too", async () => {
    const w = await world({ opsCopy: true });
    const { report, to } = await restore(w, { journal: w.olderJournal });
    expectNothingLinked(report, to);
    expect(report.checks.at(-1)?.detail).toBe("journal-not-newer: lacks 0 tombstones of the copy and 7 entries of the newest ops copy");
    closeStores(w.stores);
  });

  it("an ops copy this host cannot read is no evidence", async () => {
    const w = await world({ opsCopy: true });
    const { report } = await restore(w, { journal: w.olderJournal, opsIdentities: { ok: true, identities: [] } });
    expect(report.ok).toBe(true);
    expect(report.journal.applied).toBe(0);
    closeStores(w.stores);
  });

  it("--journal from another path applies its tombstones, also after a total loss", async () => {
    const w = await world();
    const { report, to } = await restore(w, { dataDir: emptyDataDir(), journal: w.newerJournal });
    expect(report.ok).toBe(true);
    expect(report.journal).toEqual({ path: w.newerJournal, entries: 7, applied: 7 });
    expect(tombstones(to)).toBe(7);
    expect(filesHolding(join(to, ".."), w.word)).toEqual([]);
    expect(report.warnings).toContain("no backup_state for this scope in ops.sqlite: restore ops.sqlite first; counts were not checked");
    closeStores(w.stores);
  });

  it("an unreadable --journal counts as none", async () => {
    const w = await world();
    const broken = join(tempDir(), "ops.sqlite");
    writeFileSync(broken, "not a database, not at all, just some text that is long enough");
    const { report, to } = await restore(w, { journal: broken });
    expectNothingLinked(report, to);
    expect(report.journal.path).toBeNull();
    closeStores(w.stores);
  });

  it("--accept-lost-tombstones restores without a journal and names the risk", async () => {
    const w = await world();
    const { report, to } = await restore(w, { dataDir: emptyDataDir(), acceptLostTombstones: true });
    expect(report.ok).toBe(true);
    expect(report.warnings).toContain(LOST);
    expect(report.journal).toEqual({ path: null, entries: 0, applied: 0 });
    expect(existsSync(to)).toBe(true);
    expect(filesHolding(join(to, ".."), w.word).length).toBeGreaterThan(0);
    closeStores(w.stores);
  });

  it("--accept-lost-tombstones goes on with whatever journal exists", async () => {
    const w = await world({ opsCopy: true });
    const { report } = await restore(w, { journal: w.olderJournal, acceptLostTombstones: true });
    expect(report.ok).toBe(true);
    expect(report.warnings).toContain(LOST);
    expect(report.journal.path).toBe(w.olderJournal);
    closeStores(w.stores);
  });

  it("still refuses a target that exists, before it reads anything", async () => {
    const w = await world();
    const existing = join(tempDir("groundnote-restore-"), "taken.sqlite");
    writeFileSync(existing, "keep");
    await expect(restore(w, { to: existing })).rejects.toBeInstanceOf(RestoreRefused);
    closeStores(w.stores);
  });
});

describe("groundnote restore flags (docs/redaction.md 7.2)", () => {
  const noOps: OpsCall = () => Promise.reject(new Error("restore needs no service"));

  function cli(w: World, env: Record<string, string> = {}): { io: CommandIo; out: string[]; err: string[] } {
    const cwd = tempDir("groundnote-cli-");
    writeFileSync(join(cwd, "groundnote.json"), JSON.stringify({ ...validConfig(), scopes: [{ name: "acme", providers_allowed: [] }], backup: w.backup }));
    const out: string[] = [];
    const err: string[] = [];
    const io: CommandIo = {
      env: { GROUNDNOTE_CONFIG: join(cwd, "groundnote.json"), GROUNDNOTE_DATA_DIR: emptyDataDir(), GROUNDNOTE_KEY_DIR: w.keyDir.root ?? "", ...env },
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t),
      fetch: () => Promise.reject(new Error("no fetch in this test")),
      runner: () => ({ status: 127, stderr: "" }),
      cwd,
      home: cwd,
      stdin: { isTTY: false, readAll: () => Promise.resolve(""), readSecret: () => Promise.resolve(""), readLine: () => Promise.resolve("") },
    };
    return { io, out, err };
  }

  it("exit 3 without a journal, nothing written; the identity never appears", async () => {
    const w = await world();
    const c = cli(w);
    expect(await runCommand(["restore", "--scope", "acme", "--to", "out.sqlite"], c.io, () => noOps)).toBe(3);
    expect(existsSync(join(c.io.cwd, "out.sqlite"))).toBe(false);
    expect(c.err.join("")).toContain("FAILED journal-newer: journal-not-newer: no journal");
    expect(c.err.join("")).toContain("nothing written");
    expect([...c.out, ...c.err].join("")).not.toContain("AGE-SECRET-KEY-1");
    closeStores(w.stores);
  });

  it("--journal is the operator's own argument in the report", async () => {
    const w = await world();
    const c = cli(w);
    const journal = "my-ops.sqlite";
    copyFileSync(w.newerJournal, join(c.io.cwd, journal));
    expect(await runCommand(["restore", "--scope", "acme", "--to", "out.sqlite", "--journal", journal, "--json"], c.io, () => noOps)).toBe(0);
    expect((JSON.parse(c.out.join("")) as RestoreReport).journal).toEqual({ path: journal, entries: 7, applied: 7 });
    closeStores(w.stores);
  });

  it("--accept-lost-tombstones restores and warns on stderr", async () => {
    const w = await world();
    const c = cli(w);
    expect(await runCommand(["restore", "--scope", "acme", "--to", "out.sqlite", "--accept-lost-tombstones"], c.io, () => noOps)).toBe(0);
    expect(c.err.join("")).toContain(`warning: ${LOST}`);
    expect(existsSync(join(c.io.cwd, "out.sqlite"))).toBe(true);
    closeStores(w.stores);
  });

  it("without GROUNDNOTE_KEY_DIR the fetch fails with key-missing", async () => {
    const w = await world();
    const c = cli(w, { GROUNDNOTE_KEY_DIR: "" });
    expect(await runCommand(["restore", "--scope", "acme", "--to", "out.sqlite", "--accept-lost-tombstones"], c.io, () => noOps)).toBe(3);
    expect(c.err.join("")).toContain("FAILED fetch-copy: key-missing");
    closeStores(w.stores);
  });
});

describe("verify and probe always use the live journal (docs/redaction.md section 8)", () => {
  async function foreignCopy(): Promise<{ w: World; live: Stores; keyDir: KeyDirectory; deps: ProbeDeps }> {
    const w = await world({ copyAfter: true });
    const live = openStores(tempDir());
    live.scopes.create("acme");
    seedCanary(live.scopes.open("acme"), w.word);
    live.scopes.recordWrite("acme");
    // The same identities and an empty journal: this journal has never heard of the copy's tombstones.
    live.ops.createKey({ scope: "acme", keyId: w.stores.ops.currentKeyId("acme") ?? "", recipient: w.stores.ops.currentKey("acme")?.recipient ?? "" });
    const deps: ProbeDeps = { dataDir: live.dataDir, zone: "Europe/Berlin", backup: w.backup, scopes: live.scopes, ops: live.ops, runner: () => ({ status: 127, stderr: "" }), snapshot: vacuumInto, now: () => NOW, lexical: DEFAULT_OPTIONS, keyDir: w.keyDir };
    return { w, live, keyDir: w.keyDir, deps };
  }

  it("verify fails tombstones-subset on a tombstone the live journal lacks", async () => {
    const { w, live, deps } = await foreignCopy();
    const report = await verifyBackups(deps, ["acme"]);
    const checks = report.scopes[0]?.sources[1]?.checks ?? [];
    expect(checks.find((c) => c.check === "tombstones-subset")).toEqual({ check: "tombstones-subset", ok: false, detail: "7 tombstones are not in the journal" });
    expect(checks.map((c) => c.check)).not.toContain("tombstones-replayed");
    expect(report.ok).toBe(false);
    closeStores(live);
    closeStores(w.stores);
  });

  it("probe fails tombstones-subset before the replay, and has no way around it", async () => {
    const { w, live, deps } = await foreignCopy();
    const answer = await probeBackups(deps, ["acme"]);
    const checks = answer.scopes[0]?.checks ?? [];
    expect(checks.find((c) => c.check === "tombstones-subset")).toMatchObject({ ok: false });
    expect(checks.map((c) => c.check)).not.toContain("tombstones-replayed");
    expect(checks.map((c) => c.check)).not.toContain("journal-newer");
    expect(answer.ok).toBe(false);
    closeStores(live);
    closeStores(w.stores);
  });
});
