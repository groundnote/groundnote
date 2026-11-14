import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { StartupError } from "../config/errors.js";
import { loadConfigFile, ScopeName } from "../config/file.js";
import { CommandError, CommandUsageError, EXIT, jsonLine, type CommandIo, visible } from "./cli-io.js";
import { ReseededOut } from "./schemas.js";
import { ProbeAnswer, RunAnswer, type Check } from "../backup/schemas.js";

/** `backup run`, `backup probe`, `backup nightly` (cli.md §5, D95). */

/**
 * The two ops calls, wired by the command table through the route table (`POST` run and probe on
 * the ops socket). Each returns the parsed JSON answer or throws `CommandError` with the server's code.
 */
export interface BackupCalls {
  run(): Promise<unknown>;
  probe(body: { scope?: string }): Promise<unknown>;
}

/**
 * One GET to the dead-man url without any credential, `redirect: "error"` and the given timeout;
 * resolves with the HTTP status, rejects when no answer came. Wired from the CLI's HTTP module.
 */
export type DeadmanPing = (url: string, timeoutMs: number) => Promise<number>;

export const DEADMAN_TIMEOUT_MS = 10_000;

type Deadman = "sent" | "failed" | "not-sent";

function flags(args: readonly string[], withScope: boolean): { json: boolean; scope: string | undefined } {
  const { values, positionals } = parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: true,
    options: withScope ? { json: { type: "boolean" }, scope: { type: "string" } } : { json: { type: "boolean" } },
  });
  if (positionals.length > 0) throw new CommandUsageError(`unexpected argument ${positionals[0] ?? ""}`);
  const raw = "scope" in values ? values.scope : undefined;
  if (typeof raw === "string" && !ScopeName.safeParse(raw).success) throw new CommandUsageError("a valid scope name is required (--scope)");
  return { json: values.json === true, scope: typeof raw === "string" ? raw : undefined };
}

function parsed<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } }, answer: unknown, what: string): T {
  const result = schema.safeParse(answer);
  if (!result.success) throw new CommandError("unexpected-response", `${what} answer has an unknown shape`);
  return result.data;
}

const line = (ok: boolean, text: string): string => `${ok ? "ok    " : "FAILED"} ${text}\n`;
// Every text of a run or probe answer is the host's: made visible, so it cannot steer the terminal (S1 of 4e-4).
const detailText = (detail: string | undefined): string => (detail === undefined ? "" : `: ${visible(detail)}`);
const checkText = (c: Check): string => `${visible(c.check)}${detailText(c.detail)}`;

function printRun(io: CommandIo, run: RunAnswer): void {
  if (!run.ran) {
    io.stderr(`${run.message === undefined ? "nothing to copy" : visible(run.message)}\n`);
    return;
  }
  if (run.ops !== null) io.stderr(line(run.ops.ok, `ops.sqlite → ${visible(run.ops.file)}${detailText(run.ops.detail)}`));
  for (const s of run.scopes) io.stderr(line(s.ok, `${visible(s.scope)} → ${visible(s.file)}${detailText(s.detail)}`));
}

function printProbe(io: CommandIo, probe: ProbeAnswer): void {
  io.stderr(line(probe.ops.ok, "ops.sqlite"));
  for (const c of probe.ops.checks) io.stderr(`  ${line(c.ok, checkText(c))}`);
  for (const s of probe.scopes) {
    io.stderr(line(s.ok, visible(s.scope)));
    for (const c of s.checks) io.stderr(`  ${line(c.ok, checkText(c))}`);
    if (s.export !== null) io.stderr(`  export ${visible(s.export.file)} (sha256 ${visible(s.export.sha256)})\n`);
  }
  if (probe.scopes.length === 0) io.stderr("no created scope to probe\n");
}

/** `groundnote backup run [--json]`: exit 0 when every copy succeeded (or Litestream), else 1. */
export async function backupRun(args: readonly string[], io: CommandIo, calls: BackupCalls): Promise<number> {
  const { json } = flags(args, false);
  const answer = await calls.run();
  const run = parsed(RunAnswer, answer, "backup run");
  if (json) io.stdout(`${jsonLine(answer)}\n`);
  else printRun(io, run);
  return run.ok ? EXIT.ok : EXIT.failed;
}

/** `groundnote backup probe [--scope <s>] [--json]`: exit 0 when every check passed, else 3. */
export async function backupProbe(args: readonly string[], io: CommandIo, calls: BackupCalls): Promise<number> {
  const { json, scope } = flags(args, true);
  const answer = await calls.probe(scope === undefined ? {} : { scope });
  const probe = parsed(ProbeAnswer, answer, "backup probe");
  if (json) io.stdout(`${jsonLine(answer)}\n`);
  else printProbe(io, probe);
  return probe.ok ? EXIT.ok : EXIT.verifyFailed;
}

/** `groundnote backup reseeded --scope <s> [--json]` (docs/redaction.md 4.5): after the prefix and the local metadata are gone. */
export async function backupReseeded(args: readonly string[], io: CommandIo, reseed: (body: { scope: string }) => Promise<unknown>): Promise<number> {
  const { json, scope } = flags(args, true);
  if (scope === undefined) throw new CommandUsageError("a valid scope name is required (--scope)");
  const answer = await reseed({ scope });
  const reseeded = parsed(ReseededOut, answer, "backup reseeded");
  if (json) io.stdout(`${jsonLine(answer)}\n`);
  else io.stderr(`recorded for ${reseeded.scope}: ${String(reseeded.purged)} tombstones purged; start Litestream for a new snapshot without history\n`);
  return EXIT.ok;
}

/** The dead-man url from `groundnote.json`; only its host is ever printed (the path is often the secret). */
function deadmanUrl(io: CommandIo): URL {
  let config;
  try {
    config = loadConfigFile(resolve(io.cwd, io.env.GROUNDNOTE_CONFIG ?? "./groundnote.json"));
  } catch (error) {
    if (error instanceof StartupError) throw new CommandError(error.reason, "groundnote.json cannot be read; backup nightly needs backup.deadman_url");
    throw error;
  }
  const url = new URL(config.backup.deadman_url);
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new CommandError("deadman-url-invalid", `backup.deadman_url must be https (http only for loopback), host ${url.host}`);
  }
  return url;
}

async function ping(io: CommandIo, send: DeadmanPing, url: URL): Promise<Deadman> {
  try {
    const status = await send(url.href, DEADMAN_TIMEOUT_MS);
    if (status >= 200 && status <= 299) return "sent";
    io.stderr(`deadman-failed: ${url.host} answered HTTP ${String(status)}\n`);
  } catch (error) {
    // The url is never echoed: an error text may hold it.
    const reason = error instanceof Error && error.name === "TimeoutError" ? "timed out" : "no answer or a redirect";
    io.stderr(`deadman-failed: ${url.host}: ${reason}\n`);
  }
  return "failed";
}

/**
 * `groundnote backup nightly [--json]`: run, then probe, then one GET to `backup.deadman_url`, only
 * if both succeeded. A failed run skips the probe (exit 1), a failed probe exits 3, a failed ping
 * exits 1; in every failure case no ping is sent. `--json`: `{ok, run, probe, deadman}`.
 */
export async function backupNightly(args: readonly string[], io: CommandIo, calls: BackupCalls & { ping: DeadmanPing }): Promise<number> {
  const { json } = flags(args, false);
  const url = deadmanUrl(io);
  const runAnswer = await calls.run();
  const run = parsed(RunAnswer, runAnswer, "backup run");
  if (!json) printRun(io, run);
  const finish = (code: number, probe: unknown, deadman: Deadman): number => {
    if (json) io.stdout(`${jsonLine({ ok: code === EXIT.ok, run: runAnswer, probe, deadman })}\n`);
    else io.stderr(`dead-man ping to ${url.host}: ${deadman}\n`);
    return code;
  };
  if (!run.ok) return finish(EXIT.failed, null, "not-sent");
  let probeAnswer: unknown;
  try {
    probeAnswer = await calls.probe({});
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    io.stderr(`${visible(error.code)}: ${visible(error.message)}\n`);
    return finish(EXIT.failed, null, "not-sent");
  }
  const probe = parsed(ProbeAnswer, probeAnswer, "backup probe");
  if (!json) printProbe(io, probe);
  if (!probe.ok) return finish(EXIT.verifyFailed, probeAnswer, "not-sent");
  const deadman = await ping(io, calls.ping, url);
  return finish(deadman === "sent" ? EXIT.ok : EXIT.failed, probeAnswer, deadman);
}
