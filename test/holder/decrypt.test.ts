import { chmodSync, existsSync, mkdirSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { ageDecrypter, trustedAge, type TrustedAge } from "../../src/holder/decrypt.js";
import { tempDir } from "../support/db.js";
import { fakeAge, ownedStat, recorded, type FakeAge } from "./fake-age.js";

// The production port of the own unwrap (architecture.md §16.14 4e-2) against an invented `age`: a Node script under
// the test's tmpdir that records what it was started with. No real age or age-plugin-se, no real identity.

const UID = process.getuid?.() ?? -1;
const BLOB = Buffer.from("age-encryption.org/v1 invented bytes standing in for a blob", "utf8");

/**
 * The environment the fake saw. On macOS CoreFoundation sets `__CF_USER_TEXT_ENCODING` inside every process that lacks
 * it, the fake's Node included, so that one name is the child's own and not passed by the port.
 */
function childEnv(fake: FakeAge): Record<string, string> {
  const env = { ...recorded(fake).env };
  if (process.platform === "darwin") delete env.__CF_USER_TEXT_ENCODING;
  return env;
}

function checked(fake: FakeAge, plugin = fake.plugin): TrustedAge {
  const result = trustedAge({ identity: fake.identity, age: { bin: fake.bin, plugin } }, { uid: UID, statOf: ownedStat });
  if (!result.ok) throw new Error(result.code);
  return result.age;
}

describe("ageDecrypter: the child age (4e-2)", () => {
  it("starts age with -d -i <identity> and nothing else, the blob on stdin, an environment of exactly PATH, the plaintext from stdout", async () => {
    const fake = fakeAge("echo");
    const age = checked(fake);
    const result = await ageDecrypter(age)(BLOB, 4096);
    expect(result).toEqual({ ok: true, plain: BLOB });
    const seen = recorded(fake);
    expect(seen.argv).toEqual(["-d", "-i", realpathSync(fake.identity)]);
    expect(seen.argv).not.toContain("-o");
    expect(childEnv(fake)).toEqual({ PATH: realpathSync(dirname(fake.plugin)) });
  });

  it("a plugin reached through a symlink gives the directory of its target, never that of the link", async () => {
    const fake = fakeAge("echo");
    const links = join(tempDir("holder-age-links-"), "links");
    mkdirSync(links, { mode: 0o700 });
    symlinkSync(fake.plugin, join(links, "age-plugin-se"));
    const age = checked(fake, join(links, "age-plugin-se"));
    expect(age.pluginDir).toBe(realpathSync(dirname(fake.plugin)));
    await ageDecrypter(age)(BLOB, 4096);
    expect(childEnv(fake)).toEqual({ PATH: realpathSync(dirname(fake.plugin)) });
  });

  it("a child whose stdout passes size_bucket is killed with sealed-blob-decrypt-bound", async () => {
    const fake = fakeAge("flood");
    expect(await ageDecrypter(checked(fake))(BLOB, 256)).toEqual({ ok: false, code: "sealed-blob-decrypt-bound" });
    expect(() => process.kill(recorded(fake).pid, 0)).toThrow();
  });

  it("only a missing plugin, a failed start and the round's end are passing; any other exit, an unknown message too, is sealed-blob-unwrap", async () => {
    expect(await ageDecrypter(checked(fakeAge("undecryptable")))(BLOB, 4096)).toEqual({ ok: false, code: "sealed-blob-unwrap" });
    expect(await ageDecrypter(checked(fakeAge("unknown")))(BLOB, 4096)).toEqual({ ok: false, code: "sealed-blob-unwrap" });
    expect(await ageDecrypter(checked(fakeAge("fail")))(BLOB, 4096)).toEqual({ ok: false, code: "sealed-blob-decrypt-transient" });
    const gone = checked(fakeAge("echo"));
    expect(await ageDecrypter({ ...gone, bin: join(dirname(gone.bin), "absent") })(BLOB, 4096)).toEqual({ ok: false, code: "sealed-blob-decrypt-transient" });
    const hang = fakeAge("hang");
    const cut = new AbortController();
    cut.abort();
    expect(await ageDecrypter(checked(hang))(BLOB, 4096, cut.signal)).toEqual({ ok: false, code: "sealed-blob-decrypt-transient" });
  });

  it("refuses an identity group or others may read (S3)", () => {
    const fake = fakeAge("echo");
    chmodSync(fake.identity, 0o640);
    expect(trustedAge({ identity: fake.identity, age: { bin: fake.bin, plugin: fake.plugin } }, { uid: UID, statOf: ownedStat })).toEqual({ ok: false, code: "sealed-age-untrusted", detail: `${realpathSync(fake.identity)} is readable by group or others (chmod 600)` });
  });
});

describe("trustedAge: the paths of the holder's file (4e-2)", () => {
  it("refuses a relative or missing path as sealed-age-missing", () => {
    const fake = fakeAge("echo");
    const rights = { uid: UID, statOf: ownedStat };
    expect(trustedAge({ identity: fake.identity, age: { bin: "age", plugin: fake.plugin } }, rights)).toMatchObject({ ok: false, code: "sealed-age-missing" });
    expect(trustedAge({ identity: fake.identity, age: { bin: fake.bin, plugin: join(dirname(fake.plugin), "absent", "age-plugin-se") } }, rights)).toMatchObject({ ok: false, code: "sealed-age-missing" });
    expect(trustedAge({ identity: join(dirname(fake.identity), "absent.txt"), age: { bin: fake.bin, plugin: fake.plugin } }, rights)).toMatchObject({ ok: false, code: "sealed-age-missing" });
  });

  it("refuses a file writable by the group, of age, plugin or identity, as sealed-age-untrusted", () => {
    for (const which of ["bin", "plugin", "identity"] as const) {
      const fake = fakeAge("echo");
      chmodSync(fake[which], which === "identity" ? 0o620 : 0o770);
      const target = realpathSync(fake[which]);
      const statOf = (path: string): ReturnType<typeof ownedStat> => (path === target ? statSync(path) : ownedStat(path));
      const result = trustedAge({ identity: fake.identity, age: { bin: fake.bin, plugin: fake.plugin } }, { uid: UID, statOf });
      expect(result).toEqual({ ok: false, code: "sealed-age-untrusted", detail: `${target} is writable by group or others` });
    }
  });

  it("refuses a file under /tmp without an injected owner: the sticky bit is no exception", () => {
    const fake = fakeAge("echo");
    const result = trustedAge({ identity: fake.identity, age: { bin: fake.bin, plugin: fake.plugin } }, { uid: UID });
    expect(result).toMatchObject({ ok: false, code: "sealed-age-untrusted" });
  });

  it("refuses a plugin whose resolved name is not age-plugin-se, also behind a link of that name", () => {
    const misnamed = fakeAge("echo", "age-plugin-yubikey");
    const rights = { uid: UID, statOf: ownedStat };
    expect(trustedAge({ identity: misnamed.identity, age: { bin: misnamed.bin, plugin: misnamed.plugin } }, rights)).toMatchObject({ ok: false, code: "sealed-age-untrusted" });
    const link = join(tempDir("holder-age-misnamed-"), "age-plugin-se");
    symlinkSync(misnamed.plugin, link);
    expect(existsSync(link)).toBe(true);
    expect(trustedAge({ identity: misnamed.identity, age: { bin: misnamed.bin, plugin: link } }, rights)).toMatchObject({ ok: false, code: "sealed-age-untrusted" });
  });
});
