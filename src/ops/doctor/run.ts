import { parseArgs } from "node:util";
import type { CommandIo } from "../cli-io.js";
import { CommandUsageError, EXIT, jsonLine, visible } from "../cli-io.js";
import type { DoctorReport, Finding } from "../schemas.js";
import { gatherFindings, type DoctorRemote } from "./gather.js";
import { nodeSystem, type DoctorSystem } from "./system.js";

export interface DoctorIo extends Pick<CommandIo, "env" | "stdout" | "stderr" | "cwd" | "home"> {
  remote: DoctorRemote;
  cliVersion: string;
  /** Injected in tests; the real host otherwise. */
  system?: DoctorSystem;
  now?: () => Date;
}

const LABEL: Readonly<Record<Finding["status"], string>> = { ok: "ok   ", warn: "WARN ", fail: "FAIL ", skip: "skip " };

function human(io: DoctorIo, report: DoctorReport): void {
  const width = Math.max(...report.checks.map((f) => f.id.length));
  // Message and remedy quote the host's answers (ids, codes, paths): made visible, so they cannot steer the terminal.
  for (const f of report.checks) {
    io.stderr(`${LABEL[f.status]} ${f.id.padEnd(width)}  ${visible(f.message)}\n`);
    if (f.remedy !== null) io.stderr(`${" ".repeat(width + 8)}→ ${visible(f.remedy)}\n`);
  }
  const failed = report.checks.filter((f) => f.status === "fail").length;
  const warned = report.checks.filter((f) => f.status === "warn").length;
  io.stderr(`doctor: ${String(failed)} fail, ${String(warned)} warn\n`);
}

/**
 * `groundnote doctor [--json]` (cli.md §6): exit 0 without `fail`, 3 with any `fail`, 1 when no
 * report can be produced, 2 for wrong usage (thrown as `CommandUsageError`). `--json` prints exactly
 * one `DoctorReport` line on stdout; the human form goes to stderr. No finding carries a token.
 */
export async function runDoctor(args: readonly string[], io: DoctorIo): Promise<number> {
  const { values, positionals } = parseArgs({ args: [...args], strict: true, allowPositionals: true, options: { json: { type: "boolean" } } });
  if (positionals.length > 0) throw new CommandUsageError(`unexpected argument ${positionals[0] ?? ""}`);
  const now = (io.now ?? (() => new Date()))();
  let checks: Finding[];
  try {
    checks = await gatherFindings({ env: io.env, cwd: io.cwd, home: io.home, now, cliVersion: io.cliVersion, remote: io.remote, system: io.system ?? nodeSystem });
  } catch (error) {
    const message = error instanceof Error ? error.message : "unexpected error";
    io.stderr(`doctor-failed: ${visible(message)}\n`);
    if (values.json === true) io.stdout(`${jsonLine({ error: "doctor-failed", message })}\n`);
    return EXIT.failed;
  }
  const report: DoctorReport = { ok: checks.every((f) => f.status !== "fail"), at: now.toISOString(), cli_version: io.cliVersion, checks };
  if (values.json === true) io.stdout(`${jsonLine(report)}\n`);
  else human(io, report);
  return report.ok ? EXIT.ok : EXIT.verifyFailed;
}
