import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { resolveSshKeygen, sshFingerprint, verifySshSignature } from "../../src/sealed/ssh-signature.js";
import { KEYGEN, sshKey, sshSign } from "../helpers/sealed-keys.js";
import type { SshTestKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";

const NS = "groundnote-sealed-confirm";
const message = Buffer.from('{"v":1}', "utf8");
let ed: SshTestKey;
let ec: SshTestKey;
let outsider: SshTestKey;

beforeAll(() => {
  ed = sshKey("ed25519");
  ec = sshKey("ecdsa");
  outsider = sshKey("ed25519");
});

function verify(signature: string, signers = [ed.publicKey, ec.publicKey], body: Uint8Array = message, namespace: typeof NS | "groundnote-sealed-set" = NS) {
  return verifySshSignature({ keygen: KEYGEN, namespace, message: body, signature, signers });
}

describe("sealed SSH signatures", () => {
  it("sshFingerprint prints what ssh-keygen -lf prints", () => {
    for (const key of [ed, ec]) {
      const printed = spawnSync(KEYGEN, ["-lf", `${key.path}.pub`]).stdout.toString("utf8").split(" ")[1];
      expect(sshFingerprint(key.publicKey)).toBe(printed);
    }
  });

  it("accepts an ed25519 and an ecdsa P-256 signature and names the signer's fingerprint", async () => {
    for (const key of [ed, ec]) {
      expect(await verify(sshSign(key, NS, message))).toEqual({ ok: true, fingerprint: sshFingerprint(key.publicKey), key: key.publicKey });
    }
  });

  it("refuses a key that is not a signer, a flipped byte, another namespace and a malformed block", async () => {
    expect(await verify(sshSign(outsider, NS, message))).toEqual({ ok: false, code: "sealed-not-a-signer" });
    const flipped = Buffer.from(message);
    flipped[2] = (flipped[2] ?? 0) ^ 1;
    expect(await verify(sshSign(ed, NS, message), undefined, flipped)).toEqual({ ok: false, code: "sealed-signature-invalid" });
    expect(await verify(sshSign(ed, NS, message), undefined, message, "groundnote-sealed-set")).toEqual({ ok: false, code: "sealed-signature-invalid" });
    expect(await verify("not a signature")).toEqual({ ok: false, code: "sealed-signature-malformed" });
  });

  it("leaves no allowed_signers directory behind", async () => {
    await verify(sshSign(ed, NS, message));
    await verify(sshSign(ed, NS, message), undefined, Buffer.from("other"));
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith("groundnote-sshsig-"))).toEqual([]);
  });

  it("resolves ssh-keygen only at an absolute path", () => {
    expect(resolveSshKeygen(KEYGEN)).toBe(KEYGEN);
    expect(() => resolveSshKeygen("ssh-keygen")).toThrow(/sealed-ssh-keygen-missing/);
    expect(() => resolveSshKeygen("/usr/bin")).toThrow(/sealed-ssh-keygen-missing/);
    expect(() => resolveSshKeygen("/nonexistent/ssh-keygen")).toThrow(/sealed-ssh-keygen-missing/);
  });
});

describe("a verification that times out (4f-1e-2b-1 point 8)", () => {
  it("marks the refusal with timeout: true beside sealed-signature-invalid, an invalid signature without it", async () => {
    const hanging = join(tempDir("sshsig-hang-"), "ssh-keygen");
    writeFileSync(hanging, "#!/bin/sh\nexec sleep 30\n", { mode: 0o700 });
    const signature = sshSign(ed, NS, message);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = verifySshSignature({ keygen: hanging, namespace: NS, message, signature, signers: [ed.publicKey] });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await pending).toEqual({ ok: false, code: "sealed-signature-invalid", timeout: true });
    } finally {
      vi.useRealTimers();
    }
    expect(await verify(signature, [ed.publicKey], Buffer.from('{"v":2}', "utf8"))).toEqual({ ok: false, code: "sealed-signature-invalid" });
  });
});

describe("the end of a verification after its timer (R5/S2, S3 of the review of 4f-1e-2b-1)", () => {
  // The script writes `<path>.ready` once its trap stands, so the timers fire only after that.
  async function afterTimer(script: string, steps: readonly number[]): Promise<{ result: unknown; pendingAfter: boolean[] }> {
    const keygen = join(tempDir("sshsig-trap-"), "ssh-keygen");
    writeFileSync(keygen, `#!/bin/sh\n${script}\n`, { mode: 0o700 });
    const signature = sshSign(ed, NS, message);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const end = { settled: false };
      const pending = verifySshSignature({ keygen, namespace: NS, message, signature, signers: [ed.publicKey] }).finally(() => (end.settled = true));
      while (!existsSync(`${keygen}.ready`)) await new Promise((done) => setImmediate(done));
      const pendingAfter: boolean[] = [];
      for (const step of steps) {
        await vi.advanceTimersByTimeAsync(step);
        for (let turn = 0; turn < 50 && !end.settled; turn += 1) await new Promise((done) => setImmediate(done));
        pendingAfter.push(!end.settled);
      }
      return { result: await pending, pendingAfter };
    } finally {
      vi.useRealTimers();
    }
  }

  it("an exit code after the timer's SIGTERM is the exit code, no timeout", async () => {
    const { result } = await afterTimer(`trap 'kill $p; exit 1' TERM\nsleep 30 &\np=$!\n: > "$0.ready"\nwait`, [10_000]);
    expect(result).toEqual({ ok: false, code: "sealed-signature-invalid" });
  });

  it("a child that ignores SIGTERM gets SIGKILL 2 s later, and that is a timeout", async () => {
    const { result, pendingAfter } = await afterTimer(`trap '' TERM\n: > "$0.ready"\nexec sleep 30`, [10_000, 2_000]);
    expect(pendingAfter).toEqual([true, false]);
    expect(result).toEqual({ ok: false, code: "sealed-signature-invalid", timeout: true });
  });
});
