import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AGE_HEADER, decryptFile, encryptBuffer, encryptFile, generateKey } from "../../src/keys/age.js";
import { requireAgeCli } from "../support/age-cli.js";
import { tempDir } from "../support/db.js";

const ageCli = requireAgeCli();

describe("the age file format", () => {
  it("every file starts with the header of the age standard", async () => {
    const key = await generateKey();
    expect((await encryptBuffer(Buffer.from("x"), key.recipient)).subarray(0, AGE_HEADER.length).toString()).toBe("age-encryption.org/v1");
    const dir = tempDir("groundnote-interop-");
    writeFileSync(join(dir, "plain"), "x");
    await encryptFile(join(dir, "plain"), join(dir, "c.age"), key.recipient);
    expect(readFileSync(join(dir, "c.age"), "latin1").split("\n")[0]).toBe("age-encryption.org/v1");
  });
});

describe("interop with the age CLI", () => {
  it.skipIf(!ageCli)("age CLI not installed; typage round trip covered by test/keys/age.test.ts: age decrypts what typage wrote", async () => {
    const dir = tempDir("groundnote-interop-");
    const key = await generateKey();
    writeFileSync(join(dir, "plain"), "readable without Groundnote");
    writeFileSync(join(dir, "id.key"), `${key.identity}\n`, { mode: 0o600 });
    await encryptFile(join(dir, "plain"), join(dir, "c.age"), key.recipient);
    const out = spawnSync("age", ["-d", "-i", join(dir, "id.key"), join(dir, "c.age")], { encoding: "utf8" });
    expect(out.status).toBe(0);
    expect(out.stdout).toBe("readable without Groundnote");
  });

  it.skipIf(!ageCli)("age CLI not installed; typage round trip covered by test/keys/age.test.ts: age decrypts an export", async () => {
    const dir = tempDir("groundnote-interop-");
    const key = await generateKey();
    writeFileSync(join(dir, "id.key"), `${key.identity}\n`, { mode: 0o600 });
    writeFileSync(join(dir, "f.tar.gz.age"), await encryptBuffer(Buffer.from("an archive"), key.recipient));
    const out = spawnSync("age", ["-d", "-i", join(dir, "id.key"), join(dir, "f.tar.gz.age")], { encoding: "utf8" });
    expect(out.status).toBe(0);
    expect(out.stdout).toBe("an archive");
  });

  it.skipIf(!ageCli)("age CLI not installed; typage round trip covered by test/keys/age.test.ts: typage decrypts what age wrote", async () => {
    const dir = tempDir("groundnote-interop-");
    const key = await generateKey();
    writeFileSync(join(dir, "plain"), "written by the age CLI");
    const made = spawnSync("age", ["-r", key.recipient, "-o", join(dir, "c.age"), join(dir, "plain")], { encoding: "utf8" });
    expect(made.status).toBe(0);
    expect(await decryptFile(join(dir, "c.age"), join(dir, "out"), [key])).toBe(key.keyId);
    expect(readFileSync(join(dir, "out"), "utf8")).toBe("written by the age CLI");
  });
});

describe("requireAgeCli", () => {
  it("says whether the CLI exists when nothing requires it", () => {
    expect(requireAgeCli({}, () => true)).toBe(true);
    expect(requireAgeCli({}, () => false)).toBe(false);
    expect(requireAgeCli({ GROUNDNOTE_REQUIRE_AGE: "0" }, () => false)).toBe(false);
  });

  it("fails instead of skipping when GROUNDNOTE_REQUIRE_AGE=1 and the CLI is missing", () => {
    expect(() => requireAgeCli({ GROUNDNOTE_REQUIRE_AGE: "1" }, () => false)).toThrow("GROUNDNOTE_REQUIRE_AGE=1, but the age CLI is not installed");
    expect(requireAgeCli({ GROUNDNOTE_REQUIRE_AGE: "1" }, () => true)).toBe(true);
  });
});
