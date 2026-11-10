import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generateKey } from "../../src/keys/age.js";
import { INSTANCE_KEY, KeyDirectory } from "../../src/keys/directory.js";
import { CommandUsageError, type CommandIo, type OpsCall } from "../../src/ops/cli-io.js";
import { KEY_COMMANDS } from "../../src/ops/cli-keys.js";
import { COMMAND_NAMES } from "../../src/ops/cli-run.js";
import { KeyList } from "../../src/ops/schemas.js";
import { addKey, keyDirectory } from "../support/keys.js";
import { closeStores, seededScope, tempDir, type Stores } from "../support/db.js";
import { opsFixture, type OpsFixture } from "../support/ops.js";

const SECRET = "AGE-SECRET-KEY-1";

function clock(): () => Date {
  let ms = Date.parse("2026-11-06T10:00:00.000Z");
  return () => new Date((ms += 1000));
}

function setup(keyDir: KeyDirectory = keyDirectory()): { f: OpsFixture; keyDir: KeyDirectory; stores: Stores } {
  const { stores } = seededScope();
  const f = opsFixture({ stores, keyDir, now: clock() });
  return { f, keyDir, stores };
}

async function register(f: OpsFixture, keyDir: KeyDirectory, scope: string, rotate = false): Promise<{ status: number; body: Record<string, unknown>; keyId: string }> {
  const key = await addKey(keyDir, scope);
  const response = await f.post("/ops/keys", { scope, key_id: key.keyId, recipient: key.recipient, ...(rotate ? { rotate: true } : {}) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown>, keyId: key.keyId };
}

describe("POST /ops/keys (docs/redaction.md section 9)", () => {
  it("registers a key after checking it can read the matching identity", async () => {
    const { f, keyDir, stores } = setup();
    const first = await register(f, keyDir, "acme");
    expect(first.status).toBe(201);
    expect(stores.ops.currentKey("acme")?.keyId).toBe(first.keyId);
    expect(JSON.stringify(first.body)).not.toContain(SECRET);
    expect(f.logs.join("")).not.toContain(SECRET);
    closeStores(stores);
  });

  it("key-exists with a current key, key-missing on a rotation without one, scope-unknown for a stranger", async () => {
    const { f, keyDir, stores } = setup();
    expect((await register(f, keyDir, "acme", true)).body).toEqual({ error: "key-missing" });
    await register(f, keyDir, "acme");
    const again = await register(f, keyDir, "acme");
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: "key-exists" });
    const stranger = await register(f, keyDir, "nobody");
    expect(stranger.status).toBe(400);
    expect(stranger.body).toEqual({ error: "scope-unknown" });
    closeStores(stores);
  });

  it("key-unreadable when the service has no such identity, or another one under that id", async () => {
    const { f, keyDir, stores } = setup();
    const foreign = await generateKey();
    const absent = await f.post("/ops/keys", { scope: "acme", key_id: foreign.keyId, recipient: foreign.recipient });
    expect(absent.status).toBe(409);
    expect(await absent.json()).toEqual({ error: "key-unreadable" });
    const own = await addKey(keyDir, "acme");
    const mismatched = await f.post("/ops/keys", { scope: "acme", key_id: own.keyId, recipient: foreign.recipient });
    expect(await mismatched.json()).toEqual({ error: "key-unreadable" });
    expect(stores.ops.currentKey("acme")).toBeUndefined();
    closeStores(stores);
  });

  it("key-unreadable without a key directory; post-quantum recipients and malformed ids are refused", async () => {
    const { f, stores } = setup(new KeyDirectory(undefined));
    const key = await generateKey();
    expect(await (await f.post("/ops/keys", { scope: "acme", key_id: key.keyId, recipient: key.recipient })).json()).toEqual({ error: "key-unreadable" });
    for (const recipient of ["age1pq1abc", `age1tag1${"q".repeat(54)}`, `age1pq1${"q".repeat(55)}`, `age1tagpq1${"q".repeat(52)}`, `age1${"q".repeat(59)}`]) {
      expect((await f.post("/ops/keys", { scope: "acme", key_id: key.keyId, recipient })).status).toBe(400);
    }
    expect((await f.post("/ops/keys", { scope: "acme", key_id: "../evil", recipient: key.recipient })).status).toBe(400);
    closeStores(stores);
  });

  it("rotation makes the new key current and stamps the previous one, in one step", async () => {
    const { f, keyDir, stores } = setup();
    const first = await register(f, keyDir, "acme");
    const second = await register(f, keyDir, "acme", true);
    expect(second.status).toBe(201);
    expect(second.body.rotated).toBe(first.keyId);
    expect(stores.ops.currentKey("acme")?.keyId).toBe(second.keyId);
    expect(stores.ops.getKey("acme", first.keyId)?.rotatedAt).not.toBeNull();
    closeStores(stores);
  });

  it("the instance key is its own owner", async () => {
    const { f, keyDir, stores } = setup();
    const instance = await register(f, keyDir, INSTANCE_KEY);
    expect(instance.status).toBe(201);
    expect(stores.ops.currentKeyId(INSTANCE_KEY)).toBe(instance.keyId);
    expect(stores.ops.currentKeyId("acme")).toBeNull();
    closeStores(stores);
  });
});

describe("GET /ops/keys", () => {
  it("names ids, recipients, times and whether the identity file exists, never an identity", async () => {
    const { f, keyDir, stores } = setup();
    const { keyId } = await register(f, keyDir, "acme");
    const response = await f.get("/ops/keys?scope=acme");
    const text = await response.text();
    expect(text).not.toContain(SECRET);
    expect(KeyList.parse(JSON.parse(text)).keys).toEqual([expect.objectContaining({ scope: "acme", key_id: keyId, current: true, identity_present: true, rotated_at: null, discarded_at: null })]);
    expect((await f.get("/ops/keys?scope=nobody")).status).toBe(400);
    closeStores(stores);
  });
});

describe("POST /ops/keys/discard", () => {
  async function rotated(): Promise<{ f: OpsFixture; keyDir: KeyDirectory; stores: Stores; old: string; current: string }> {
    const s = setup();
    const old = (await register(s.f, s.keyDir, "acme")).keyId;
    const current = (await register(s.f, s.keyDir, "acme", true)).keyId;
    return { ...s, old, current };
  }

  it("refuses the current key and an unknown key", async () => {
    const { f, stores, current } = await rotated();
    const refused = await f.post("/ops/keys/discard", { scope: "acme", key_id: current });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "key-is-current" });
    expect((await f.post("/ops/keys/discard", { scope: "acme", key_id: "k000000000000" })).status).toBe(404);
    closeStores(stores);
  });

  it("409 discard-needs-verified-backup without a passed restore under the new key", async () => {
    const { f, stores, old } = await rotated();
    const refused = await f.post("/ops/keys/discard", { scope: "acme", key_id: old });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "discard-needs-verified-backup" });
    expect(stores.ops.getKey("acme", old)?.discardedAt).toBeNull();
    closeStores(stores);
  });

  it.each([
    ["a proof under the old key", (old: string): { keyId: string; at: string } => ({ keyId: old, at: "2026-11-07T00:00:00.000Z" })],
    ["a proof from before the rotation", (_old: string, current: string): { keyId: string; at: string } => ({ keyId: current, at: "2026-11-01T00:00:00.000Z" })],
  ])("%s does not count", async (_label, proof) => {
    const { f, stores, old, current } = await rotated();
    stores.ops.recordProven("acme", proof(old, current));
    expect(await (await f.post("/ops/keys/discard", { scope: "acme", key_id: old })).json()).toEqual({ error: "discard-needs-verified-backup" });
    closeStores(stores);
  });

  it("with a proof newer than the rotation it records discarded_at, once", async () => {
    const { f, stores, old, current } = await rotated();
    stores.ops.recordProven("acme", { keyId: current, at: "2026-11-07T00:00:00.000Z" });
    const done = await f.post("/ops/keys/discard", { scope: "acme", key_id: old });
    expect(done.status).toBe(200);
    const first = (await done.json()) as { discarded_at: string };
    expect(first.discarded_at).toEqual(expect.any(String));
    const again = await f.post("/ops/keys/discard", { scope: "acme", key_id: old });
    expect(((await again.json()) as { discarded_at: string }).discarded_at).toBe(first.discarded_at);
    expect(stores.ops.discardedKeyIds("acme")).toEqual(new Set([old]));
    closeStores(stores);
  });

  it("the instance key reads its proof from the newest passed probe", async () => {
    const { f, keyDir, stores } = setup();
    const old = (await register(f, keyDir, INSTANCE_KEY)).keyId;
    const current = (await register(f, keyDir, INSTANCE_KEY, true)).keyId;
    expect(await (await f.post("/ops/keys/discard", { scope: INSTANCE_KEY, key_id: old })).json()).toEqual({ error: "discard-needs-verified-backup" });
    const at = "2026-11-07T00:00:00.000Z";
    stores.ops.appendBackupRun({ kind: "probe", backupKind: "copy", startedAt: at, finishedAt: at, ok: true, result: { ops: { key_id: current } } });
    expect((await f.post("/ops/keys/discard", { scope: INSTANCE_KEY, key_id: old })).status).toBe(200);
    closeStores(stores);
  });
});

describe("groundnote key … (docs/redaction.md section 9)", () => {
  interface Cli {
    io: CommandIo;
    out: string[];
    err: string[];
    ops: () => OpsCall;
  }

  function cli(f: OpsFixture, keyDir: KeyDirectory): Cli {
    const out: string[] = [];
    const err: string[] = [];
    const call: OpsCall = async (method, target, body) => {
      const response = await f.app.request(target, {
        method,
        headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() };
    };
    const io: CommandIo = {
      env: { GROUNDNOTE_KEY_DIR: keyDir.root },
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t),
      fetch: () => Promise.reject(new Error("no fetch in this test")),
      runner: () => ({ status: 127, stderr: "" }),
      cwd: tempDir("groundnote-keys-cli-"),
      home: "/nonexistent",
      stdin: { isTTY: false, readAll: () => Promise.resolve(""), readSecret: () => Promise.resolve(""), readLine: () => Promise.resolve("") },
    };
    return { io, out, err, ops: () => call };
  }

  const run = (name: string, args: string[], c: Cli): Promise<number> => Promise.resolve((KEY_COMMANDS[name] ?? (() => { throw new Error(name); }))(args, c.io, c.ops));

  describe("when the answer of a registration does not settle it", () => {
    function wrapped(c: Cli, around: (call: OpsCall) => OpsCall): Cli {
      const call = c.ops();
      return { ...c, ops: () => around(call) };
    }
    const identityFiles = (keyDir: KeyDirectory): string[] => readdirSync(keyDir.directoryOf("acme")).filter((name) => name.endsWith(".key"));

    it("a rotate whose answer is lost after the commit keeps the identity of the now current key and says what to do", async () => {
      const { f, keyDir, stores } = setup();
      const c = cli(f, keyDir);
      expect(await run("key create", ["--scope", "acme"], c)).toBe(0);
      const lost = wrapped(c, (call) => async (method, target, body) => {
        await call(method, target, body);
        throw new Error("socket hang up");
      });
      await expect(run("key rotate", ["--scope", "acme"], lost)).rejects.toThrow("socket hang up");
      const current = stores.ops.currentKeyId("acme") ?? "";
      expect(identityFiles(keyDir)).toContain(`${current}.key`);
      expect(c.err.join("")).toContain("key list");
    });

    it("a server failure keeps the identity too", async () => {
      const { f, keyDir } = setup();
      const c = cli(f, keyDir);
      const failing = wrapped(c, () => () => Promise.resolve({ status: 503, body: { error: "scope-locked", message: "locked" } }));
      await expect(run("key create", ["--scope", "acme"], failing)).rejects.toThrow();
      expect(identityFiles(keyDir)).toHaveLength(1);
    });

    it("a 4xx without an error body is no clear refusal and keeps the identity", async () => {
      const { f, keyDir } = setup();
      const c = cli(f, keyDir);
      const odd = wrapped(c, () => () => Promise.resolve({ status: 404, body: "not found" }));
      await expect(run("key create", ["--scope", "acme"], odd)).rejects.toThrow();
      expect(identityFiles(keyDir)).toHaveLength(1);
    });

    it("a clear 4xx refusal removes the identity that was never registered", async () => {
      const { f, keyDir } = setup();
      const c = cli(f, keyDir);
      expect(await run("key create", ["--scope", "acme"], c)).toBe(0);
      await expect(run("key create", ["--scope", "acme"], c)).rejects.toThrow();
      expect(identityFiles(keyDir)).toHaveLength(1);
    });
  });

  it("offers the commands", () => {
    expect(COMMAND_NAMES).toEqual(expect.arrayContaining(["key create", "key rotate", "key list", "key discard"]));
  });

  it("create writes the file and registers it; rotate adds one and hints at older states; no output holds an identity", async () => {
    const { f, keyDir, stores } = setup();
    const c = cli(f, keyDir);
    expect(await run("key create", ["--scope", "acme"], c)).toBe(0);
    const first = stores.ops.currentKey("acme");
    expect(first).toBeDefined();
    expect(existsSync(join(keyDir.directoryOf("acme"), `${first?.keyId ?? ""}.key`))).toBe(true);
    expect(await run("key rotate", ["--scope", "acme", "--json"], c)).toBe(0);
    expect(JSON.parse(c.out.join(""))).toMatchObject({ scope: "acme", rotated: first?.keyId });
    const second = stores.ops.currentKeyId("acme") ?? "";
    expect(await run("key rotate", ["--scope", "acme"], c)).toBe(0);
    expect(await run("key create", ["--instance"], c)).toBe(0);
    expect(existsSync(keyDir.directoryOf(INSTANCE_KEY))).toBe(true);
    expect(await run("key list", ["--scope", "acme"], c)).toBe(0);
    const text = [...c.out, ...c.err, ...f.logs].join("");
    expect(text).not.toContain(SECRET);
    expect(text).toContain("vault");
    expect(text).toContain(`older states stay readable with ${second}`);
    closeStores(stores);
  });

  it("a refused registration leaves no identity behind", async () => {
    const { f, keyDir, stores } = setup();
    const c = cli(f, keyDir);
    await run("key create", ["--scope", "acme"], c);
    await expect(run("key create", ["--scope", "acme"], c)).rejects.toMatchObject({ code: "key-exists" });
    const loaded = await keyDir.load("acme");
    expect(loaded.ok && loaded.identities.length).toBe(1);
    closeStores(stores);
  });

  it("needs GROUNDNOTE_KEY_DIR, and one owner", async () => {
    const { f, keyDir, stores } = setup();
    const c = cli(f, keyDir);
    await expect(run("key create", [], c)).rejects.toBeInstanceOf(CommandUsageError);
    await expect(run("key create", ["--scope", "acme", "--instance"], c)).rejects.toBeInstanceOf(CommandUsageError);
    c.io.env = {};
    await expect(run("key create", ["--scope", "acme"], c)).rejects.toMatchObject({ code: "key-missing" });
    closeStores(stores);
  });

  it("discard needs --confirm with the same id, and shows what becomes unreadable", async () => {
    const { f, keyDir, stores } = setup();
    const c = cli(f, keyDir);
    await run("key create", ["--scope", "acme"], c);
    const old = stores.ops.currentKeyId("acme") ?? "";
    await run("key rotate", ["--scope", "acme"], c);
    await expect(run("key discard", ["--scope", "acme", "--key", old], c)).rejects.toThrow(/unreadable for good.*--confirm/);
    await expect(run("key discard", ["--scope", "acme", "--key", old, "--confirm", "k000000000000"], c)).rejects.toBeInstanceOf(CommandUsageError);
    await expect(run("key discard", ["--scope", "acme", "--key", old, "--confirm", old], c)).rejects.toMatchObject({ code: "discard-needs-verified-backup" });
    expect(keyDir.present("acme", old)).toBe(true);
    stores.ops.recordProven("acme", { keyId: stores.ops.currentKeyId("acme") ?? "", at: "2026-11-07T00:00:00.000Z" });
    expect(await run("key discard", ["--scope", "acme", "--key", old, "--confirm", old], c)).toBe(0);
    expect(keyDir.present("acme", old)).toBe(false);
    expect(c.err.join("")).toMatch(/unreadable now; destroy the vault copy/);
    closeStores(stores);
  });

});
