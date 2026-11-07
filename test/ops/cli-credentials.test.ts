import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cliConfigPath, loadSource } from "../../src/ops/cli-credentials.js";
import { tempDir } from "../support/db.js";
import { TOKEN, URL_BASE } from "./support/cli-harness.js";

function setup(): { io: { env: Record<string, string>; home: string }; file: string } {
  const home = tempDir("groundnote-cred-");
  const io = { env: {}, home };
  const file = cliConfigPath(io);
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  return { io, file };
}

function privateFile(path: string): void {
  writeFileSync(path, JSON.stringify({ url: URL_BASE, token: TOKEN }));
  chmodSync(path, 0o600);
}

const refusal = (io: { env: Record<string, string>; home: string }): unknown => {
  try {
    loadSource(io);
  } catch (error) {
    return error;
  }
  return undefined;
};

describe("cli.json is read through one descriptor", () => {
  it("reads a regular 0600 file of this user, and nothing when there is none", () => {
    const { io, file } = setup();
    expect(loadSource(io)).toBeUndefined();
    privateFile(file);
    expect(loadSource(io)).toEqual({ url: URL_BASE, token: TOKEN });
  });

  it("refuses a symlink to a valid 0600 file with credentials-file-permissions", () => {
    const { io, file } = setup();
    const target = join(tempDir("groundnote-cred-target-"), "cli.json");
    privateFile(target);
    symlinkSync(target, file);
    expect(refusal(io)).toMatchObject({ code: "credentials-file-permissions" });
  });

  it("refuses a FIFO without blocking, and a file of another mode", () => {
    const { io, file } = setup();
    execFileSync("mkfifo", ["-m", "600", file]);
    expect(refusal(io)).toMatchObject({ code: "credentials-file-permissions" });
    const other = setup();
    privateFile(other.file);
    chmodSync(other.file, 0o640);
    expect(refusal(other.io)).toMatchObject({ code: "credentials-file-permissions" });
    chmodSync(other.file, 0o000);
    expect(refusal(other.io)).toMatchObject({ code: "credentials-file-permissions" });
  });
});
