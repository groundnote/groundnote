import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AGE_HEADER, decryptBuffer, decryptFile, describeIdentity, encryptBuffer, encryptFile, generateKey, hasAgeHeader, isPlainSqlite, keyIdOf, Undecryptable } from "../../src/keys/age.js";
import { keyDirOverlap } from "../../src/config/startup.js";
import { INSTANCE_KEY, KeyDirectory, removeIdentity, writeIdentity } from "../../src/keys/directory.js";
import { tempDir } from "../support/db.js";
import { addKey, keyDirectory } from "../support/keys.js";

const SECRET = "AGE-SECRET-KEY-1";

describe("age files (typage)", () => {
  it("generates X25519 identities: recipient age1…, key id k + 12 hex of the recipient", async () => {
    const key = await generateKey();
    expect(key.identity.startsWith(SECRET)).toBe(true);
    expect(key.recipient).toMatch(/^age1[02-9ac-hj-np-z]{58}$/);
    expect(key.keyId).toMatch(/^k[0-9a-f]{12}$/);
    expect(key.keyId).toBe(keyIdOf(key.recipient));
    expect(await describeIdentity(key.identity)).toEqual(key);
  });

  it("round trips a file by stream; the file is an age file, 0600, and names the key id that fitted", async () => {
    const dir = tempDir("groundnote-age-");
    const plain = join(dir, "plain");
    const content = Buffer.alloc(300 * 1024, "payload ");
    writeFileSync(plain, content);
    const [wrong, right] = [await generateKey(), await generateKey()];
    await encryptFile(plain, join(dir, "c.age"), right.recipient);
    const cipher = readFileSync(join(dir, "c.age"));
    expect(cipher.subarray(0, AGE_HEADER.length).toString()).toBe(AGE_HEADER);
    expect(hasAgeHeader(cipher)).toBe(true);
    expect(cipher.includes("payload ")).toBe(false);
    expect(statSync(join(dir, "c.age")).mode & 0o777).toBe(0o600);
    expect(await decryptFile(join(dir, "c.age"), join(dir, "out"), [wrong, right])).toBe(right.keyId);
    expect(readFileSync(join(dir, "out")).equals(content)).toBe(true);
    expect(statSync(join(dir, "out")).mode & 0o777).toBe(0o600);
  });

  it("refuses a wrong key and a truncated file, and leaves no output", async () => {
    const dir = tempDir("groundnote-age-");
    writeFileSync(join(dir, "plain"), Buffer.alloc(200 * 1024, "x"));
    const [wrong, right] = [await generateKey(), await generateKey()];
    await encryptFile(join(dir, "plain"), join(dir, "c.age"), right.recipient);
    await expect(decryptFile(join(dir, "c.age"), join(dir, "a"), [wrong])).rejects.toBeInstanceOf(Undecryptable);
    await expect(decryptFile(join(dir, "c.age"), join(dir, "a"), [])).rejects.toBeInstanceOf(Undecryptable);
    expect(existsSync(join(dir, "a"))).toBe(false);
    truncateSync(join(dir, "c.age"), statSync(join(dir, "c.age")).size - 1000);
    await expect(decryptFile(join(dir, "c.age"), join(dir, "b"), [right])).rejects.toBeInstanceOf(Undecryptable);
    expect(existsSync(join(dir, "b"))).toBe(false);
  });

  it("never overwrites an output file", async () => {
    const dir = tempDir("groundnote-age-");
    writeFileSync(join(dir, "plain"), "x");
    const key = await generateKey();
    await encryptFile(join(dir, "plain"), join(dir, "c.age"), key.recipient);
    writeFileSync(join(dir, "taken"), "kept");
    await expect(decryptFile(join(dir, "c.age"), join(dir, "taken"), [key])).rejects.toMatchObject({ code: "EEXIST" });
    await expect(encryptFile(join(dir, "plain"), join(dir, "taken"), key.recipient)).rejects.toMatchObject({ code: "EEXIST" });
    expect(readFileSync(join(dir, "taken"), "utf8")).toBe("kept");
  });

  it("round trips a buffer and refuses a wrong key", async () => {
    const [wrong, right] = [await generateKey(), await generateKey()];
    const cipher = await encryptBuffer(Buffer.from("archive"), right.recipient);
    expect(hasAgeHeader(cipher)).toBe(true);
    const out = await decryptBuffer(cipher, [wrong, right]);
    expect(out.keyId).toBe(right.keyId);
    expect(out.plain.toString()).toBe("archive");
    await expect(decryptBuffer(cipher, [wrong])).rejects.toBeInstanceOf(Undecryptable);
  });

  it("tells a plain SQLite file by its content, whatever its name", () => {
    const dir = tempDir("groundnote-age-");
    writeFileSync(join(dir, "named.age"), Buffer.from("SQLite format 3\0rest", "latin1"));
    writeFileSync(join(dir, "other"), "age-encryption.org/v1\n");
    expect(isPlainSqlite(join(dir, "named.age"))).toBe(true);
    expect(isPlainSqlite(join(dir, "other"))).toBe(false);
  });
});

describe("the key directory (docs/redaction.md section 9)", () => {
  it("a missing variable is key-missing; a missing owner has no identity", async () => {
    expect(await new KeyDirectory(undefined).load("acme")).toMatchObject({ ok: false, code: "key-missing" });
    expect(await keyDirectory().load("acme")).toEqual({ ok: true, identities: [] });
  });

  it("reads instance and scope keys from their own folders, without discarded ones", async () => {
    const keys = keyDirectory();
    const ops = await addKey(keys, INSTANCE_KEY);
    const [a, b] = [await addKey(keys, "acme"), await addKey(keys, "acme")];
    expect(existsSync(join(keys.root ?? "", "instance", `${ops.keyId}.key`))).toBe(true);
    expect(existsSync(join(keys.root ?? "", "scopes", "acme", `${a.keyId}.key`))).toBe(true);
    const loaded = await keys.load("acme");
    expect(loaded.ok && loaded.identities.map((k) => k.keyId).sort()).toEqual([a.keyId, b.keyId].sort());
    const without = await keys.load("acme", new Set([a.keyId]));
    expect(without.ok && without.identities.map((k) => k.keyId)).toEqual([b.keyId]);
    expect(keys.present("acme", a.keyId)).toBe(true);
    removeIdentity(keys, "acme", a.keyId);
    expect(keys.present("acme", a.keyId)).toBe(false);
  });

  it("writes 0600 in 0700 folders, never over an existing file", async () => {
    const keys = keyDirectory();
    const key = await generateKey();
    const path = writeIdentity(keys, "acme", key);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(keys.root ?? "", "scopes", "acme")).mode & 0o777).toBe(0o700);
    expect(() => writeIdentity(keys, "acme", key)).toThrow(/EEXIST/);
  });

  it.each([
    ["a world-readable file", (path: string) => { chmodSync(path, 0o644); }],
    ["a group-readable folder", (path: string) => { chmodSync(join(path, ".."), 0o750); }],
  ])("%s is key-unreadable, and the detail holds no key material", async (_label, breakIt) => {
    const keys = keyDirectory();
    const key = await addKey(keys, "acme");
    breakIt(join(keys.directoryOf("acme"), `${key.keyId}.key`));
    const loaded = await keys.load("acme");
    expect(loaded).toMatchObject({ ok: false, code: "key-unreadable" });
    expect(JSON.stringify(loaded)).not.toContain(SECRET);
  });

  it("accepts 0400 and 0500, as a read-only mount has them", async () => {
    const keys = keyDirectory();
    const key = await addKey(keys, "acme");
    const dir = keys.directoryOf("acme");
    chmodSync(join(dir, `${key.keyId}.key`), 0o400);
    chmodSync(dir, 0o500);
    const loaded = await keys.load("acme");
    chmodSync(dir, 0o700);
    expect(loaded.ok).toBe(true);
  });

  it("a file with other content or another key's name is key-unreadable, and says nothing of what it holds", async () => {
    const keys = keyDirectory();
    const key = await addKey(keys, "acme");
    const dir = keys.directoryOf("acme");
    const other = await generateKey();
    writeFileSync(join(dir, "k000000000000.key"), `${other.identity}\n`, { mode: 0o600 });
    const named = await keys.load("acme");
    expect(named).toMatchObject({ ok: false, code: "key-unreadable" });
    expect(JSON.stringify(named)).not.toContain(SECRET);
    writeFileSync(join(dir, "k000000000000.key"), "AGE-SECRET-KEY-1BROKEN\n", { mode: 0o600 });
    const broken = await keys.load("acme");
    expect(broken).toMatchObject({ ok: false, code: "key-unreadable" });
    expect(JSON.stringify(broken)).not.toContain(SECRET);
    expect(key.keyId).toMatch(/^k/);
  });

  it("names an overlap in either direction", () => {
    const base = tempDir("groundnote-overlap-");
    const inside = join(base, "keys");
    mkdirSync(inside);
    expect(keyDirOverlap(inside, [base])).toBe(base);
    expect(keyDirOverlap(base, [inside])).toBe(inside);
    expect(keyDirOverlap(base, [base])).toBe(base);
    expect(keyDirOverlap(inside, [join(base, "other")])).toBeNull();
  });
});
