import { copyFileSync, existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { fetchBackup, fetchOpsBackup, usableIdentities } from "../../src/backup/fetch.js";
import { inspectFile } from "../../src/backup/inspect.js";
import { probeBackups, type ProbeDeps } from "../../src/backup/probe.js";
import { runBackup, type RunDeps } from "../../src/backup/run.js";
import { vacuumInto, type Snapshot } from "../../src/backup/snapshot.js";
import { verifyBackups } from "../../src/backup/verify.js";
import type { Config } from "../../src/config/file.js";
import { sha256Hex } from "../../src/export/export.js";
import { AGE_HEADER, decryptBuffer, decryptFile, generateKey, hasAgeHeader, Undecryptable } from "../../src/keys/age.js";
import { INSTANCE_KEY, KeyDirectory } from "../../src/keys/directory.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { closeStores, insert, NOW, ruleRow, tempDir, type Stores } from "../support/db.js";
import { addKey, keyedDirectory, unseal } from "../support/keys.js";
import { opsFixture } from "../support/ops.js";
import { richScope } from "./seed.js";

const DEADMAN = "https://hc.example.org/ping/abc";
const SECRET = "AGE-SECRET-KEY-1";
const unusedRunner = (): { status: number; stderr: string } => ({ status: 127, stderr: "not used" });

function copyBackup(directory: string, extra: Partial<Extract<Config["backup"], { kind: "copy" }>> = {}): Config["backup"] {
  return { kind: "copy", directory, deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30, ...extra };
}

interface Setup {
  stores: Stores;
  keyDir: KeyDirectory;
  directory: string;
  backup: Config["backup"];
  run(overrides?: Partial<RunDeps>): ReturnType<typeof runBackup>;
  probeDeps: ProbeDeps;
}

async function setup(extra: Partial<Extract<Config["backup"], { kind: "copy" }>> = {}): Promise<Setup> {
  const { stores } = richScope();
  const keyDir = await keyedDirectory(stores.ops, ["acme"]);
  const directory = realpathSync(tempDir("groundnote-copy-"));
  const backup = copyBackup(directory, extra);
  const run = (overrides: Partial<RunDeps> = {}): ReturnType<typeof runBackup> =>
    runBackup({ dataDir: stores.dataDir, backup, configured: ["acme", "beta"], scopes: stores.scopes, ops: stores.ops, snapshot: vacuumInto, now: () => NOW, keyDir, ...overrides });
  const probeDeps: ProbeDeps = { dataDir: stores.dataDir, zone: "Europe/Berlin", backup, scopes: stores.scopes, ops: stores.ops, runner: unusedRunner, snapshot: vacuumInto, now: () => NOW, lexical: DEFAULT_OPTIONS, keyDir };
  return { stores, keyDir, directory, backup, run, probeDeps };
}

const scopeCopy = (s: Pick<Setup, "directory">): string => join(s.directory, "scopes", "acme.sqlite.age");
const opsCopy = (s: Pick<Setup, "directory">): string => join(s.directory, "ops.sqlite.age");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

describe("backup run writes only ciphertext into backup.directory (docs/redaction.md section 8)", () => {
  it("a watcher on the directory sees only .age, .sha256, .mac and .tmp- files, and the plaintext stays in the data dir", async () => {
    const s = await setup();
    const seen = new Map<string, Set<string>>();
    const state = { running: true };
    const scan = (): void => {
      for (const path of walk(s.directory)) {
        let head: Buffer;
        try {
          head = readFileSync(path).subarray(0, 32);
        } catch {
          continue;
        }
        seen.set(path, (seen.get(path) ?? new Set()).add(head.toString("latin1")));
      }
    };
    const watcher = (async () => {
      while (state.running) {
        scan();
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    const targets: string[] = [];
    const snapshot: Snapshot = (source, target) => {
      targets.push(target);
      return vacuumInto(source, target);
    };
    expect((await s.run({ snapshot })).ok).toBe(true);
    expect((await s.run({ snapshot })).ok).toBe(true);
    state.running = false;
    await watcher;
    scan();
    expect(targets.every((t) => t.startsWith(join(s.stores.dataDir, ".backup-")))).toBe(true);
    expect([...seen.keys()].filter((p) => !/\.sqlite\.age(\.sha256|\.mac)?(\.tmp-[0-9a-f-]+)?$/.test(p))).toEqual([]);
    expect([...seen.keys()].some((p) => p.includes(".tmp-"))).toBe(true);
    for (const [path, heads] of seen) {
      for (const head of heads) {
        if (head === "") continue;
        if (path.includes(".sha256")) expect(head).toMatch(/^[0-9a-f]{32}/);
        else if (path.includes(".mac")) expect(head).toMatch(/^k[0-9a-f]{12} [0-9a-f]{18}/);
        else expect(head.startsWith(AGE_HEADER.slice(0, Math.min(head.length, AGE_HEADER.length)))).toBe(true);
      }
    }
    expect(walk(s.directory).filter((p) => p.includes(".tmp-"))).toEqual([]);
    expect(readdirSync(s.stores.dataDir).filter((n) => n.startsWith(".backup-"))).toEqual([]);
    closeStores(s.stores);
  });

  it("writes the .sha256 of the ciphertext, 0600, and records key and hash", async () => {
    const s = await setup();
    const answer = await s.run();
    const file = scopeCopy(s);
    const sha = sha256Hex(readFileSync(file));
    expect(hasAgeHeader(readFileSync(file))).toBe(true);
    expect(readFileSync(`${file}.sha256`, "utf8")).toBe(`${sha}  acme.sqlite.age\n`);
    for (const path of [file, `${file}.sha256`, opsCopy(s), `${opsCopy(s)}.sha256`]) expect(statSync(path).mode & 0o777).toBe(0o600);
    const key = s.stores.ops.currentKeyId("acme");
    expect(answer.scopes[0]).toMatchObject({ key_id: key, sha256: sha });
    expect(answer.ops).toMatchObject({ key_id: s.stores.ops.currentKeyId(INSTANCE_KEY) });
    const row = s.stores.ops.db.prepare("SELECT last_copy_key_id, last_copy_sha256 FROM backup_state WHERE scope = 'acme'").get();
    expect(row).toEqual({ last_copy_key_id: key, last_copy_sha256: sha });
    expect(inspectFile(await unseal(file, s.keyDir, "acme"), "acme").checks.every((c) => c.ok)).toBe(true);
    closeStores(s.stores);
  });

  it("an ops.sqlite copy goes to the instance key, a scope copy to the scope key, and neither opens with the other", async () => {
    const s = await setup();
    await s.run();
    const instance = await s.keyDir.load(INSTANCE_KEY);
    const scope = await s.keyDir.load("acme");
    if (!instance.ok || !scope.ok) throw new Error("keys");
    await expect(decryptFile(opsCopy(s), join(tempDir(), "x"), scope.identities)).rejects.toBeInstanceOf(Undecryptable);
    await expect(decryptFile(scopeCopy(s), join(tempDir(), "x"), instance.identities)).rejects.toBeInstanceOf(Undecryptable);
    closeStores(s.stores);
  });

  it("fails the item with backup-too-large above backup.max_plain_bytes and keeps the old copy", async () => {
    const s = await setup();
    await s.run();
    const before = sha256Hex(readFileSync(scopeCopy(s)));
    const answer = await s.run({ backup: { ...s.backup, max_plain_bytes: 1 } });
    expect(answer.ok).toBe(false);
    expect(answer.scopes[0]).toMatchObject({ ok: false, detail: "backup-too-large" });
    expect(answer.ops).toMatchObject({ ok: false, detail: "backup-too-large" });
    expect(sha256Hex(readFileSync(scopeCopy(s)))).toBe(before);
    closeStores(s.stores);
  });

  it("fails with key-missing and writes nothing when GROUNDNOTE_KEY_DIR is not set", async () => {
    const s = await setup();
    const answer = await s.run({ keyDir: new KeyDirectory(undefined) });
    expect(answer.ok).toBe(false);
    expect(answer.ops?.detail).toBe("key-missing");
    expect(answer.scopes[0]?.detail).toBe("key-missing");
    expect(walk(s.directory)).toEqual([]);
    expect(s.stores.ops.getBackupState("acme")?.lastBackupAt).toBeNull();
    closeStores(s.stores);
  });

  it("fails with key-missing and writes nothing without a current key", async () => {
    const { stores } = richScope();
    const directory = realpathSync(tempDir("groundnote-copy-"));
    const answer = await runBackup({ dataDir: stores.dataDir, backup: copyBackup(directory), configured: ["acme"], scopes: stores.scopes, ops: stores.ops, snapshot: vacuumInto, now: () => NOW, keyDir: new KeyDirectory(realpathSync(tempDir())) });
    expect(answer.scopes[0]?.detail).toBe("key-missing");
    expect(walk(directory)).toEqual([]);
    closeStores(stores);
  });
});

describe("a key that cannot open what it would write (docs/redaction.md section 9)", () => {
  it("an identity that does not fit the registered recipient: key-missing, and the readable copy stays", async () => {
    const s = await setup();
    expect((await s.run()).ok).toBe(true);
    const before = readFileSync(scopeCopy(s));
    const current = s.stores.ops.currentKey("acme");
    if (current === undefined) throw new Error("no key");
    const stranger = await generateKey();
    const originalCurrentKey = s.stores.ops.currentKey.bind(s.stores.ops);
    const spy = vi.spyOn(s.stores.ops, "currentKey").mockImplementation((owner) => (owner === "acme" ? { ...current, recipient: stranger.recipient } : originalCurrentKey(owner)));
    const answer = await s.run();
    spy.mockRestore();
    expect(answer.scopes[0]?.detail).toBe("key-missing");
    expect(readFileSync(scopeCopy(s)).equals(before)).toBe(true);
    closeStores(s.stores);
  });

  it("a current key whose identity is gone: key-missing, and the readable copy stays", async () => {
    const s = await setup();
    expect((await s.run()).ok).toBe(true);
    const before = readFileSync(scopeCopy(s));
    const current = s.stores.ops.currentKeyId("acme") ?? "";
    rmSync(join(s.keyDir.directoryOf("acme"), `${current}.key`));
    const answer = await s.run();
    expect(answer.scopes[0]?.detail).toBe("key-missing");
    expect(readFileSync(scopeCopy(s)).equals(before)).toBe(true);
    closeStores(s.stores);
  });
});

describe("a plaintext copy (the upgrade case, decision 4)", () => {
  async function plaintext(s: Setup, name: string[]): Promise<string> {
    await s.run();
    const sealed = join(s.directory, ...name.slice(0, -1), `${name.at(-1) ?? ""}.age`);
    const owner = name.at(-1) === "ops.sqlite" ? INSTANCE_KEY : "acme";
    const plain = join(s.directory, ...name);
    copyFileSync(await unseal(sealed, s.keyDir, owner), plain);
    rmSync(sealed);
    rmSync(`${sealed}.sha256`);
    return plain;
  }

  it("is refused by fetch, by name and by content", async () => {
    const s = await setup();
    const plain = await plaintext(s, ["scopes", "acme.sqlite"]);
    const fetch = async (): Promise<unknown> =>
      (await fetchBackup({ kind: "copy", directory: s.directory, livePath: s.stores.scopes.path("acme"), scope: "acme", out: join(tempDir(), "o"), runner: unusedRunner, identities: await s.keyDir.load("acme"), maxPlainBytes: 2 ** 30 })).check;
    expect(await fetch()).toEqual({ check: "fetch-copy", ok: false, detail: "copy-not-encrypted" });
    copyFileSync(plain, scopeCopy(s));
    rmSync(plain);
    expect(await fetch()).toEqual({ check: "fetch-copy", ok: false, detail: "copy-not-encrypted" });
    const report = await verifyBackups({ ...s.probeDeps }, ["acme"]);
    expect(report.scopes[0]?.sources[1]?.checks[0]).toEqual({ check: "fetch-copy", ok: false, detail: "copy-not-encrypted" });
    closeStores(s.stores);
  });

  it("is refused for ops.sqlite too", async () => {
    const s = await setup();
    await plaintext(s, ["ops.sqlite"]);
    const fetched = await fetchOpsBackup({ kind: "copy", directory: s.directory, livePath: join(s.stores.dataDir, "ops.sqlite"), out: join(tempDir(), "o"), runner: unusedRunner, identities: await s.keyDir.load(INSTANCE_KEY), maxPlainBytes: 2 ** 30 });
    expect(fetched.check).toEqual({ check: "fetch-copy", ok: false, detail: "copy-not-encrypted" });
    closeStores(s.stores);
  });

  it("gets its encrypted copy from run, stays, and is named in the answer", async () => {
    const s = await setup();
    const plain = await plaintext(s, ["scopes", "acme.sqlite"]);
    const opsPlain = await plaintext(s, ["ops.sqlite"]);
    const answer = await s.run();
    expect(answer.ok).toBe(true);
    expect(answer.scopes[0]?.detail).toBe(`plaintext copy left: delete ${plain} by hand`);
    expect(answer.ops?.detail).toBe(`plaintext copy left: delete ${opsPlain} by hand`);
    expect(existsSync(plain)).toBe(true);
    expect(existsSync(opsPlain)).toBe(true);
    expect(hasAgeHeader(readFileSync(scopeCopy(s)))).toBe(true);
    rmSync(plain);
    rmSync(opsPlain);
    expect((await s.run()).scopes[0]?.detail).toBeUndefined();
    closeStores(s.stores);
  });

  it("counts as the previous copy: a smaller snapshot fails and keeps it", async () => {
    const s = await setup();
    const plain = await plaintext(s, ["scopes", "acme.sqlite"]);
    const db = new Database(plain);
    insert(db, "rule", ruleRow(9));
    db.close();
    const answer = await s.run();
    expect(answer.scopes[0]?.detail).toMatch(/no-regression: rule 3 < 4/);
    expect(existsSync(plain)).toBe(true);
    expect(existsSync(scopeCopy(s))).toBe(false);
    closeStores(s.stores);
  });

  it("a plaintext SQLite under the .age name cannot be a floor: the item fails and the file stays", async () => {
    const s = await setup();
    const plain = await plaintext(s, ["scopes", "acme.sqlite"]);
    copyFileSync(plain, scopeCopy(s));
    rmSync(plain);
    const answer = await s.run();
    expect(answer.scopes[0]?.detail).toMatch(/previous copy unreadable: copy-not-encrypted/);
    closeStores(s.stores);
  });
});

describe("verify and probe decrypt (docs/redaction.md section 8)", () => {
  it("verify records the key that opened the copy as proven", async () => {
    const s = await setup();
    await s.run();
    const report = await verifyBackups(s.probeDeps, ["acme"]);
    expect(report.ok).toBe(true);
    const row = s.stores.ops.db.prepare("SELECT proven_key_id, proven_at FROM backup_state WHERE scope = 'acme'").get();
    expect(row).toEqual({ proven_key_id: s.stores.ops.currentKeyId("acme"), proven_at: NOW.toISOString() });
    closeStores(s.stores);
  });

  it("a foreign key is copy-unauthenticated; a missing variable is key-missing; both prove nothing", async () => {
    const s = await setup();
    await s.run();
    const empty = new KeyDirectory(realpathSync(tempDir()));
    const wrong = await verifyBackups({ ...s.probeDeps, keyDir: empty }, ["acme"]);
    expect(wrong.scopes[0]?.sources[1]?.checks[0]).toEqual({ check: "fetch-copy", ok: false, detail: "copy-unauthenticated" });
    const missing = await probeBackups({ ...s.probeDeps, keyDir: new KeyDirectory(undefined) }, ["acme"]);
    expect(missing.ops.checks[0]).toEqual({ check: "fetch-copy", ok: false, detail: "key-missing" });
    expect(missing.scopes[0]?.checks[0]).toEqual({ check: "fetch-copy", ok: false, detail: "key-missing" });
    expect(s.stores.ops.provenKey("acme")).toBeUndefined();
    closeStores(s.stores);
  });

  it("probe names the keys, proves them, and its archive decrypts with the scope key only", async () => {
    const exportDir = realpathSync(tempDir("groundnote-export-"));
    const s = await setup({ export_directory: exportDir });
    await s.run();
    const answer = await probeBackups(s.probeDeps, ["acme"]);
    expect(answer.ok).toBe(true);
    expect(answer.ops.key_id).toBe(s.stores.ops.currentKeyId(INSTANCE_KEY));
    expect(s.stores.ops.provenKey("acme")).toEqual({ keyId: s.stores.ops.currentKeyId("acme"), at: NOW.toISOString() });
    const file = answer.scopes[0]?.export?.file ?? "";
    expect(file.endsWith(".tar.gz.age")).toBe(true);
    const cipher = readFileSync(file);
    const scope = await s.keyDir.load("acme");
    const instance = await s.keyDir.load(INSTANCE_KEY);
    if (!scope.ok || !instance.ok) throw new Error("keys");
    expect((await decryptBuffer(cipher, scope.identities)).plain.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));
    await expect(decryptBuffer(cipher, instance.identities)).rejects.toBeInstanceOf(Undecryptable);
    closeStores(s.stores);
  });

  it("the export check fails with key-missing and backup-too-large, and no archive is left", async () => {
    const exportDir = realpathSync(tempDir("groundnote-export-"));
    const s = await setup({ export_directory: exportDir });
    await s.run();
    const tooLarge = await probeBackups({ ...s.probeDeps, backup: { ...s.backup, max_plain_bytes: 1 } }, ["acme"]);
    expect(tooLarge.scopes[0]?.checks[0]).toEqual({ check: "fetch-copy", ok: false, detail: "backup-too-large" });
    const litestream = { kind: "litestream", target: "s3://b/g", prefix: "g", deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30, export_directory: exportDir } as const;
    const replica = { scope: await unseal(scopeCopy(s), s.keyDir, "acme"), ops: await unseal(opsCopy(s), s.keyDir, INSTANCE_KEY) };
    const runner = (_program: string, args: readonly string[]): { status: number; stderr: string } => {
      copyFileSync((args[3] ?? "").endsWith("ops.sqlite") ? replica.ops : replica.scope, args[2] ?? "");
      return { status: 0, stderr: "" };
    };
    const archiveTooLarge = await probeBackups({ ...s.probeDeps, backup: { ...litestream, max_plain_bytes: 1 }, runner }, ["acme"]);
    expect(archiveTooLarge.scopes[0]?.checks.at(-1)).toEqual({ check: "export", ok: false, detail: "backup-too-large" });
    const missing = await probeBackups({ ...s.probeDeps, backup: litestream, runner, keyDir: new KeyDirectory(undefined) }, ["acme"]);
    expect(missing.scopes[0]?.checks.at(-1)).toEqual({ check: "export", ok: false, detail: "key-missing" });
    expect(existsSync(join(exportDir, "acme")) ? readdirSync(join(exportDir, "acme")) : []).toEqual([]);
    const proven = await probeBackups({ ...s.probeDeps, backup: litestream, runner }, ["acme"]);
    expect(proven.ok).toBe(true);
    expect(s.stores.ops.provenKey("acme")?.keyId).toBe(s.stores.ops.currentKeyId("acme"));
    closeStores(s.stores);
  });
});

describe("rotate and discard, end to end (docs/redaction.md section 9)", () => {
  function clock(): () => Date {
    let ms = Date.parse("2026-11-06T10:00:00.000Z");
    return () => new Date((ms += 1000));
  }

  it("after discard the old copy no longer opens with the remaining identities; no answer or log holds an identity", async () => {
    const { stores } = richScope();
    const keyDir = await keyedDirectory(stores.ops, ["acme"]);
    const directory = realpathSync(tempDir("groundnote-copy-"));
    const f = opsFixture({ stores, keyDir, backup: copyBackup(directory), now: clock() });
    const answers: string[] = [];
    const post = async (path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
      const response = await f.post(path, body);
      const text = await response.text();
      answers.push(text);
      return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
    };
    const old = stores.ops.currentKeyId("acme") ?? "";
    expect((await post("/ops/backup/run", {})).body.ok).toBe(true);
    const oldCopy = join(tempDir(), "old.sqlite.age");
    copyFileSync(join(directory, "scopes", "acme.sqlite.age"), oldCopy);
    const remaining = (): ReturnType<KeyDirectory["load"]> => usableIdentities(keyDir, stores.ops, "acme");
    const before = await remaining();
    expect(before.ok && (await decryptFile(oldCopy, join(tempDir(), "control"), before.identities))).toBe(old);

    const next = await addKey(keyDir, "acme");
    expect((await post("/ops/keys", { scope: "acme", key_id: next.keyId, recipient: next.recipient, rotate: true })).status).toBe(201);
    expect((await post("/ops/keys/discard", { scope: "acme", key_id: old })).body).toEqual({ error: "discard-needs-verified-backup" });
    expect((await post("/ops/backup/run", {})).body.ok).toBe(true);
    expect(stores.ops.getBackupState("acme")).toBeDefined();
    expect((await post("/ops/keys/discard", { scope: "acme", key_id: old })).body).toEqual({ error: "discard-needs-verified-backup" });
    expect((await post("/ops/backup/probe", { scope: "acme" })).body.ok).toBe(true);
    expect(stores.ops.provenKey("acme")?.keyId).toBe(next.keyId);
    expect((await post("/ops/keys/discard", { scope: "acme", key_id: old })).status).toBe(200);

    const after = await remaining();
    if (!after.ok) throw new Error("keys");
    expect(after.identities.map((k) => k.keyId)).toEqual([next.keyId]);
    await expect(decryptFile(oldCopy, join(tempDir(), "gone"), after.identities)).rejects.toBeInstanceOf(Undecryptable);
    expect(await decryptFile(join(directory, "scopes", "acme.sqlite.age"), join(tempDir(), "new"), after.identities)).toBe(next.keyId);
    expect((await post("/ops/backup/run", {})).body.ok).toBe(true);
    const everything = [...answers, ...f.logs, await (await f.get("/ops/status")).text(), await (await f.get("/ops/keys")).text()].join("");
    expect(everything).not.toContain(SECRET);
    closeStores(stores);
  });

  it("the instance key is proven by the probe that names it", async () => {
    const { stores } = richScope();
    const keyDir = await keyedDirectory(stores.ops, ["acme"]);
    const directory = realpathSync(tempDir("groundnote-copy-"));
    const f = opsFixture({ stores, keyDir, backup: copyBackup(directory), now: clock() });
    const old = stores.ops.currentKeyId(INSTANCE_KEY) ?? "";
    const next = await addKey(keyDir, INSTANCE_KEY);
    await f.post("/ops/keys", { scope: INSTANCE_KEY, key_id: next.keyId, recipient: next.recipient, rotate: true });
    await f.post("/ops/backup/run", {});
    expect((await f.post("/ops/backup/probe", {})).status).toBe(200);
    expect(stores.ops.provenInstanceKey()?.keyId).toBe(next.keyId);
    expect((await f.post("/ops/keys/discard", { scope: INSTANCE_KEY, key_id: old })).status).toBe(200);
    closeStores(stores);
  });

  it("a key discarded in the journal is not used even if its file was left behind", async () => {
    const { stores } = richScope();
    const keyDir = await keyedDirectory(stores.ops, ["acme"]);
    const directory = realpathSync(tempDir("groundnote-copy-"));
    const old = stores.ops.currentKeyId("acme") ?? "";
    const backup = copyBackup(directory);
    const run = (): ReturnType<typeof runBackup> => runBackup({ dataDir: stores.dataDir, backup, configured: ["acme"], scopes: stores.scopes, ops: stores.ops, snapshot: vacuumInto, now: () => NOW, keyDir });
    await run();
    const next = await addKey(keyDir, "acme");
    stores.ops.rotateKey({ scope: "acme", keyId: next.keyId, recipient: next.recipient });
    stores.ops.discardKey("acme", old);
    expect(keyDir.present("acme", old)).toBe(true);
    const loaded = await usableIdentities(keyDir, stores.ops, "acme");
    expect(loaded.ok && loaded.identities.map((k) => k.keyId)).toEqual([next.keyId]);
    const answer = await run();
    expect(answer.scopes[0]?.detail).toMatch(/previous copy unreadable: copy-unauthenticated/);
    closeStores(stores);
  });
});
