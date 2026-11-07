import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fileTokenVault, TOKEN_DIRECTORY, type StoredToken, type VaultCipher } from "../../src/feeders/token-vault.js";
import { decryptBuffer, encryptBuffer, generateKey, hasAgeHeader, Undecryptable, type KeyIdentity } from "../../src/keys/age.js";
import { tempDir } from "../support/db.js";

const TOKEN: StoredToken = { feeder: "me-mail", tenant_id: "t", client_id: "c", mailbox: "anna@example.org", user_id: "oid-anna", refresh_token: "refresh-token-secret-0001", obtained_at: "2026-11-07T10:00:00.000Z" };
const BINDING = { feeder: "me-mail", tenant_id: "t", client_id: "c", mailbox: "anna@example.org" };

/** The cipher main.ts wires, over one identity that can be swapped for another key. */
function ageCipher(key: { current: KeyIdentity | null }): VaultCipher {
  return {
    encrypt: (plain) => (key.current === null ? Promise.resolve(null) : encryptBuffer(plain, key.current.recipient)),
    async decrypt(cipher) {
      if (!hasAgeHeader(cipher)) return { ok: false, code: "token-undecryptable" };
      if (key.current === null) return { ok: false, code: "key-missing" };
      try {
        return { ok: true, plain: (await decryptBuffer(cipher, [key.current])).plain };
      } catch (error) {
        if (error instanceof Undecryptable) return { ok: false, code: "token-undecryptable" };
        throw error;
      }
    },
  };
}

describe("token vault", () => {
  it("stores the token as age ciphertext, 0600 in a 0700 directory, and reads it back", async () => {
    const dir = tempDir();
    const key = { current: await generateKey() };
    const vault = fileTokenVault({ dataDir: dir, cipher: ageCipher(key) });
    expect(await vault.write(TOKEN)).toEqual({ ok: true });
    const path = join(dir, TOKEN_DIRECTORY, "me-mail.age");
    const bytes = readFileSync(path);
    expect(hasAgeHeader(bytes)).toBe(true);
    expect(bytes.toString("latin1")).not.toContain(TOKEN.refresh_token);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, TOKEN_DIRECTORY)).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(dir, TOKEN_DIRECTORY))).toEqual(["me-mail.age"]);
    expect(await vault.read(BINDING)).toEqual({ ok: true, token: TOKEN });
  });

  it("a rewrite replaces the file; no file is login-required", async () => {
    const dir = tempDir();
    const vault = fileTokenVault({ dataDir: dir, cipher: ageCipher({ current: await generateKey() }) });
    expect(await vault.read(BINDING)).toEqual({ ok: false, code: "login-required" });
    await vault.write(TOKEN);
    await vault.write({ ...TOKEN, refresh_token: "refresh-token-secret-0002" });
    expect(await vault.read(BINDING)).toMatchObject({ ok: true, token: { refresh_token: "refresh-token-secret-0002" } });
  });

  it.each([["feeder"], ["tenant_id"], ["client_id"], ["mailbox"]])("a token issued for another %s reads as login-required", async (field) => {
    const vault = fileTokenVault({ dataDir: tempDir(), cipher: ageCipher({ current: await generateKey() }) });
    await vault.write(TOKEN);
    expect(await vault.read({ ...BINDING, [field]: field === "feeder" ? "me-mail" : "other" })).toEqual(field === "feeder" ? { ok: true, token: TOKEN } : { ok: false, code: "login-required" });
  });

  it("a file copied onto another feeder's name is login-required, not that feeder's token", async () => {
    const dir = tempDir();
    const vault = fileTokenVault({ dataDir: dir, cipher: ageCipher({ current: await generateKey() }) });
    await vault.write(TOKEN);
    writeFileSync(join(dir, TOKEN_DIRECTORY, "other-mail.age"), readFileSync(join(dir, TOKEN_DIRECTORY, "me-mail.age")));
    expect(await vault.read({ ...BINDING, feeder: "other-mail" })).toEqual({ ok: false, code: "login-required" });
  });

  it("without an instance key nothing is written; a key that changed cannot read: token-undecryptable", async () => {
    const dir = tempDir();
    const key: { current: KeyIdentity | null } = { current: null };
    const vault = fileTokenVault({ dataDir: dir, cipher: ageCipher(key) });
    expect(await vault.write(TOKEN)).toEqual({ ok: false, code: "key-missing" });
    key.current = await generateKey();
    await vault.write(TOKEN);
    key.current = await generateKey();
    expect(await vault.read(BINDING)).toEqual({ ok: false, code: "token-undecryptable" });
  });

  it("refuses a feeder id that is no file name", async () => {
    const vault = fileTokenVault({ dataDir: tempDir(), cipher: ageCipher({ current: await generateKey() }) });
    await expect(vault.read({ ...BINDING, feeder: "../x" })).rejects.toThrow("feeder id is not a file name");
  });
});
