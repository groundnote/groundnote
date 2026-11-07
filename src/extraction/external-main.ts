import { readFileSync } from "node:fs";
import { jsonLogger } from "../log.js";
import { claudeCliModel } from "./claude-cli.js";
import { HttpJobSource } from "./http-jobs.js";
import { ModelRunner } from "./runner.js";

/**
 * The external runner as a program (examples/runner): one tick, then exit. The grant needs only the
 * right `extract`; its token comes from `GROUNDNOTE_TOKEN` or a file named by `GROUNDNOTE_TOKEN_FILE`.
 */

function env(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
}

async function main(): Promise<number> {
  const base = env("GROUNDNOTE_URL");
  const tokenFile = env("GROUNDNOTE_TOKEN_FILE");
  const token = env("GROUNDNOTE_TOKEN") ?? (tokenFile === undefined ? undefined : readFileSync(tokenFile, "utf8").trim());
  const scopes = process.argv.slice(2);
  if (base === undefined || token === undefined || scopes.length === 0) {
    process.stderr.write("usage: GROUNDNOTE_URL=… GROUNDNOTE_TOKEN[_FILE]=… groundnote-runner <scope> [<scope> …]\n");
    return 2;
  }
  const log = jsonLogger((line) => process.stderr.write(`${line}\n`), () => new Date());
  const runner = new ModelRunner({
    jobs: new HttpJobSource(base, token, fetch),
    model: claudeCliModel({ command: env("GROUNDNOTE_CLAUDE") ?? "claude", model: env("GROUNDNOTE_MODEL") ?? null, timeoutMs: 600_000 }),
    scopes,
    name: env("GROUNDNOTE_RUNNER") ?? "external",
    log,
  });
  const delivered = await runner.tick(Math.min(10, Math.max(1, Number(env("GROUNDNOTE_LIMIT") ?? "2"))));
  log.info("extraction-runner-tick", { delivered });
  return 0;
}

process.exitCode = await main();
