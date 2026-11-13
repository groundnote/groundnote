import { describe, expect, it } from "vitest";
import { ageDecrypter, trustedAge } from "../../src/holder/decrypt.js";
import { fakeAge, ownedStat, recorded } from "./fake-age.js";

/** The child's time limit of the own unwrap (16.14 4e-2) against a fixed limit in wall time: runs in `timed` (vitest.config.ts). */

describe("ageDecrypter: the time limit (4e-2)", () => {
  it("an age that does not end within the limit is killed as a passing failure, never a finding", async () => {
    const fake = fakeAge("hang");
    const age = trustedAge({ identity: fake.identity, age: { bin: fake.bin, plugin: fake.plugin } }, { uid: process.getuid?.() ?? -1, statOf: ownedStat });
    if (!age.ok) throw new Error(age.code);
    const started = Date.now();
    expect(await ageDecrypter(age.age, { timeoutMs: 1_500 })(Buffer.from("invented", "utf8"), 256)).toEqual({ ok: false, code: "sealed-blob-decrypt-transient" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_500);
    expect(() => process.kill(recorded(fake).pid, 0)).toThrow();
  });
});
