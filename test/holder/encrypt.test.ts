import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { ageEncrypter, encryptedLimit } from "../../src/holder/encrypt.js";
import { decryptBuffer, generateKey } from "../../src/keys/age.js";
import { checkBlobStructure } from "../../src/sealed/blob-structure.js";
import { canonicalJson, encryptionRecipients, epochSha256 } from "../../src/sealed/chain.js";
import { tagRecipient } from "../helpers/sealed-keys.js";
import { requireAgeCli } from "../support/age-cli.js";
import { chainKeys, standardSet } from "../support/sealed-chain.js";
import { fakeAge, recorded } from "./fake-age.js";

// The encrypt port of the re-seal (architecture.md §16.14 4j, §16.19 4j-3): an invented `age` that records how it was
// started, and the real age CLI where it is installed. Plaintexts and recipients are invented.

const PLAIN = Buffer.from("ERFUNDENER-KLARTEXT-0815", "utf8");

describe("ageEncrypter (16.19 4j-3)", () => {
  it("starts age -e with one -r per recipient, PATH only, the plaintext on stdin and the file from stdout, no file", async () => {
    const fake = fakeAge("echo");
    const recipients = [tagRecipient(), (await generateKey()).recipient];
    const result = await ageEncrypter({ bin: fake.bin, pluginDir: dirname(fake.plugin) })(PLAIN, recipients);
    expect(result).toEqual({ ok: true, blob: PLAIN });
    const seen = recorded(fake);
    expect(seen.argv).toEqual(["-e", "-r", recipients[0], "-r", recipients[1]]);
    // On macOS CoreFoundation sets `__CF_USER_TEXT_ENCODING` inside every process that lacks it, as in decrypt.test.ts.
    const env = { ...seen.env };
    if (process.platform === "darwin") delete env.__CF_USER_TEXT_ENCODING;
    expect(env).toEqual({ PATH: dirname(fake.plugin) });
  });

  it("an exit other than 0, an output past the bound and an abort are sealed-reseal-encrypt", async () => {
    const recipients = [tagRecipient()];
    const failed = fakeAge("unknown");
    expect(await ageEncrypter({ bin: failed.bin, pluginDir: dirname(failed.plugin) })(PLAIN, recipients)).toEqual({ ok: false, code: "sealed-reseal-encrypt" });
    const flood = fakeAge("flood");
    expect(encryptedLimit(PLAIN.length)).toBeLessThan(1024 * 1024);
    expect(await ageEncrypter({ bin: flood.bin, pluginDir: dirname(flood.plugin) })(PLAIN, recipients)).toEqual({ ok: false, code: "sealed-reseal-encrypt" });
    const hang = fakeAge("hang");
    const cut = new AbortController();
    const pending = ageEncrypter({ bin: hang.bin, pluginDir: dirname(hang.plugin) })(PLAIN, recipients, cut.signal);
    cut.abort();
    expect(await pending).toEqual({ ok: false, code: "sealed-reseal-encrypt" });
    expect(await ageEncrypter({ bin: "/invented/libexec/age", pluginDir: "/invented/libexec" })(PLAIN, recipients)).toEqual({ ok: false, code: "sealed-reseal-encrypt" });
  });

  it("a child that does not end within timeoutMs is killed: sealed-reseal-encrypt", async () => {
    const hang = fakeAge("hang");
    const started = Date.now();
    expect(await ageEncrypter({ bin: hang.bin, pluginDir: dirname(hang.plugin) }, { timeoutMs: 200 })(PLAIN, [tagRecipient()])).toEqual({ ok: false, code: "sealed-reseal-encrypt" });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it.runIf(requireAgeCli())("the real age encrypts to a standard set: the structural check passes and the recovery key opens it", async () => {
    const keys = await chainKeys();
    const set = standardSet(keys, 2, 1);
    const bin = spawnSync("sh", ["-c", "command -v age"], { encoding: "utf8" }).stdout.trim();
    const result = await ageEncrypter({ bin, pluginDir: dirname(bin) })(PLAIN, encryptionRecipients({ set, sha256: epochSha256(canonicalJson(set)) }));
    if (!result.ok) throw new Error(result.code);
    expect(checkBlobStructure(result.blob, set).ok).toBe(true);
    expect((await decryptBuffer(result.blob, [keys.recoveryIdentity])).plain.equals(PLAIN)).toBe(true);
  });
});
