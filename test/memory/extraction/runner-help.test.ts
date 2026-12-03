import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../../..");

/** Starts a runner program from its source with a configured environment, so a run would reach for the dead port. */
async function start(file: string, flag: string): Promise<{ code: number | null; out: string; err: string }> {
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GROUNDNOTE_URL: "http://127.0.0.1:9", GROUNDNOTE_TOKEN: "invented" };
  const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, file), flag], { cwd: ROOT, env });
  let out = "";
  let err = "";
  child.stdout.on("data", (c: Buffer) => (out += c.toString()));
  child.stderr.on("data", (c: Buffer) => (err += c.toString()));
  const code = await new Promise<number | null>((done) => child.on("close", done));
  return { code, out, err };
}

describe("runner programs (groundnote-runner, groundnote-judge-runner)", () => {
  for (const [file, bin] of [
    ["src/extraction/external-main.ts", "groundnote-runner"],
    ["src/extraction/judge-external-main.ts", "groundnote-judge-runner"],
  ] as const) {
    for (const flag of ["--help", "-h"]) {
      it(`${bin} ${flag} prints its usage on stdout and exits 0, even with a configured environment`, async () => {
        const { code, out, err } = await start(file, flag);
        expect({ code, err }).toEqual({ code: 0, err: "" });
        expect(out).toMatch(new RegExp(`^usage: .* ${bin} <scope> \\[<scope> …\\]\\n$`));
      }, 30_000);
    }
  }
});
