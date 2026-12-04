#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { jsonLogger } from "../log.js";
import { claudeCall } from "./claude-cli.js";
import { HttpJudgeSource, JUDGE_EXIT, runJudge } from "./judge-runner.js";
import { runnerCredential } from "./runner-credential.js";

/**
 * The external sample judge's runner as a program (D490, examples/runner): one run, then exit. The grant needs only the
 * right `judge`; its token comes from `GROUNDNOTE_TOKEN` or a file named by `GROUNDNOTE_TOKEN_FILE`, behind Cloudflare
 * Access a service token from the files of `GROUNDNOTE_ACCESS_CLIENT_ID_FILE` and `…_SECRET_FILE` (D495); neither
 * reaches the model CLI (`childEnv`). stdout stays empty; stderr carries one JSON line with counts.
 */

/** Model calls per run when `GROUNDNOTE_LIMIT` is not set: two weeks of a 30-item sample. */
const DEFAULT_LIMIT = 60;
/** At most a scope's judgements of one UTC day. */
const MAX_LIMIT = 100;
const RUNNER_NAME = /^[A-Za-z0-9_-]{1,40}$/;

function env(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
}

function limitOf(raw: string | undefined): number | undefined {
  if (raw === undefined) return DEFAULT_LIMIT;
  if (!/^\d{1,3}$/.test(raw)) return undefined;
  const limit = Number(raw);
  return limit >= 1 && limit <= MAX_LIMIT ? limit : undefined;
}

const USAGE = `usage: GROUNDNOTE_URL=… (GROUNDNOTE_TOKEN[_FILE]=… | GROUNDNOTE_ACCESS_CLIENT_ID_FILE=… GROUNDNOTE_ACCESS_CLIENT_SECRET_FILE=…) [GROUNDNOTE_LIMIT=1-${String(MAX_LIMIT)}] groundnote-judge-runner <scope> [<scope> …]\n`;

async function main(): Promise<number> {
  const scopes = process.argv.slice(2);
  // A scope name starts with a letter (ScopeName), so the flag is never a scope; it wins over a configured environment
  // and starts no run. The help is the only text this program writes to stdout.
  if (scopes.includes("--help") || scopes.includes("-h")) {
    process.stdout.write(USAGE);
    return JUDGE_EXIT.ok;
  }
  const base = env("GROUNDNOTE_URL");
  const credential = runnerCredential(env);
  const name = env("GROUNDNOTE_RUNNER") ?? "judge";
  const limit = limitOf(env("GROUNDNOTE_LIMIT"));
  if (base === undefined || !credential.ok || scopes.length === 0 || !RUNNER_NAME.test(name) || limit === undefined) {
    if (!credential.ok && credential.message !== null) process.stderr.write(`${credential.message}\n`);
    process.stderr.write(USAGE);
    return JUDGE_EXIT.usage;
  }
  const log = jsonLogger((line) => process.stderr.write(line), () => new Date());
  const cli = { command: env("GROUNDNOTE_CLAUDE") ?? "claude", timeoutMs: 300_000 };
  const run = `${name}-${randomBytes(8).toString("hex")}`;
  try {
    const report = await runJudge({
      source: new HttpJudgeSource(base, credential.credential, fetch),
      ask: async (call) => {
        const { text } = await claudeCall(cli, call);
        // The server parses and checks it; a text that is no JSON goes as it is and becomes `answer-invalid` there.
        try {
          return JSON.parse(text) as unknown;
        } catch {
          return text;
        }
      },
      scopes,
      run,
      limit,
      dryRun: env("GROUNDNOTE_DRY_RUN") === "1",
    });
    const halted = Object.entries(report.halted).flatMap(([scope, halt]) => (halt === null ? [] : [`${scope} ${halt}`]));
    const fields = { ...report, halted: halted.length === 0 ? null : halted.join(", ") };
    if (report.exit === JUDGE_EXIT.ok) log.info("judge-runner-run", fields);
    else log.warn("judge-runner-run", fields);
    return report.exit;
  } catch {
    // A network or server error: named by its class only, since a message may carry the URL or an answer.
    log.error("judge-runner-failed", { run });
    return JUDGE_EXIT.failed;
  }
}

process.exitCode = await main();
