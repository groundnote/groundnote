import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ROOT } from "../arch/graph.js";
import { HolderError } from "../../src/holder/config.js";
import { ownAuthKey } from "../../src/holder/own-key.js";
import { sshKey } from "../helpers/sealed-keys.js";
import { tempDir } from "../support/db.js";
import { cli, CLI, ENV, holderFile, waitForLine } from "./run-fixtures.js";

// The holder's own `auth_key` as `holderKeys` of the integrity gate (architecture.md §16.16, 4f-1e-2b-2 point 1,
// decided by the orchestrator, 2026-11-17): only the public half is read. Keys by `ssh-keygen` in a temp directory.

function refusal(run: () => unknown): HolderError {
  try {
    run();
  } catch (error) {
    if (error instanceof HolderError) return error;
    throw error;
  }
  throw new Error("no refusal");
}

describe("ownAuthKey reads the public half only", () => {
  it("reads <auth_key>.pub beside a private key path and never opens the private key", () => {
    const key = sshKey();
    chmodSync(key.path, 0o000);
    expect(ownAuthKey({ auth_key: key.path })).toBe(key.publicKey);
    const moved = join(tempDir("own-key-"), "agent-key");
    renameSync(`${key.path}.pub`, `${moved}.pub`);
    expect(ownAuthKey({ auth_key: moved })).toBe(key.publicKey);
  });

  it("reads a path ending in .pub as it is and drops the comment", () => {
    const key = sshKey("ecdsa");
    const path = join(tempDir("own-key-"), "agent.pub");
    writeFileSync(path, `${key.publicKey} invented comment\n`);
    expect(ownAuthKey({ auth_key: path })).toBe(key.publicKey);
  });

  it("refuses a missing file, two keys or a private key with sealed-holder-config-invalid, naming the path only", () => {
    const dir = tempDir("own-key-");
    const missing = refusal(() => ownAuthKey({ auth_key: join(dir, "absent") }));
    expect(missing.code).toBe("sealed-holder-config-invalid");
    expect(missing.detail).toContain(join(dir, "absent.pub"));

    const [one, two] = [sshKey(), sshKey()];
    const both = join(dir, "both.pub");
    writeFileSync(both, `${one.publicKey}\n${two.publicKey}\n`);
    expect(refusal(() => ownAuthKey({ auth_key: both })).code).toBe("sealed-holder-config-invalid");

    const secret = join(dir, "secret.pub");
    writeFileSync(secret, "-----BEGIN OPENSSH PRIVATE KEY-----\ninvented\n-----END OPENSSH PRIVATE KEY-----\n");
    const refused = refusal(() => ownAuthKey({ auth_key: secret }));
    expect(refused.code).toBe("sealed-holder-config-invalid");
    expect(refused.detail).not.toContain("invented");
  });
});

describe("ownAuthKey opens only a regular file reached without a symlink (S2 of the security review of 4f-1e-2b-2)", () => {
  it("refuses a .pub that is a symlink, even to a valid public key, and so never opens a private key through one", () => {
    const key = sshKey();
    const dir = tempDir("own-key-");
    symlinkSync(key.path, join(dir, "to-private.pub"));
    symlinkSync(`${key.path}.pub`, join(dir, "to-public.pub"));
    for (const name of ["to-private.pub", "to-public.pub"]) {
      const refused = refusal(() => ownAuthKey({ auth_key: join(dir, name) }));
      expect(refused.code).toBe("sealed-holder-config-invalid");
      expect(refused.detail).toContain("is a symlink");
    }
  });

  it("refuses a FIFO at once instead of waiting for a writer", () => {
    const fifo = join(tempDir("own-key-"), "agent.pub");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    const refused = refusal(() => ownAuthKey({ auth_key: fifo }));
    expect(refused.code).toBe("sealed-holder-config-invalid");
    expect(refused.detail).toContain("is no regular file");
  });
});

describe("keyholder run reads the key only with integrity_gate", () => {
  let running: ChildProcessWithoutNullStreams | undefined;
  afterEach(() => {
    running?.kill("SIGKILL");
    running = undefined;
  });

  it("with the switch and no public key the start is refused before the lock", () => {
    const absent = join(tempDir("own-key-"), "absent");
    const { config } = holderFile(undefined, { integrity_gate: true, auth_key: absent });
    const result = cli(["keyholder", "run", "--config", config]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("sealed-holder-config-invalid");
    expect(result.stderr).toContain(`${absent}.pub`);
  }, 60_000);

  it("without the switch the same file starts as before", async () => {
    const { config } = holderFile(undefined, { auth_key: join(tempDir("own-key-"), "absent") });
    const child = spawn(process.execPath, [...CLI, "keyholder", "run", "--config", config], { cwd: ROOT, env: ENV, stdio: ["pipe", "pipe", "pipe"] });
    running = child;
    expect(await waitForLine(child, "holder-started")).toContain('"fresh":true');
  }, 60_000);
});
