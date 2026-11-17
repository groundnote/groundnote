import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { ScopeName } from "../config/scope-name.js";
import { HolderError, loadHolderConfig, type HolderConfig } from "../holder/config.js";
import { httpsTransport } from "../holder/https.js";
import { holderHost } from "../holder/lock.js";
import { firstUse, keygenOf, runHolder, type HolderRuntime } from "../holder/run.js";
import { addStop, resetState, resume, type ResumeResult } from "../holder/stop.js";
import { jsonLogger } from "../log.js";
import { JSON_FLAG } from "./cli-args.js";
import type { OpsHandler } from "./cli-grants.js";
import { CommandError, CommandUsageError, emit, EXIT, type CommandIo, visible } from "./cli-io.js";
import { compareFirstUse, printMismatch, readExpectation } from "./cli-sealed-first-use.js";

/**
 * The always-on holder's commands on its own machine (docs/architecture.md §16.14 4d-2): `keyholder run`, `first-use`,
 * `stop`, `resume`, `reset-state`, each with `--config <groundnote-holder.json>`. No service, no ops token.
 */

/** Alarms end with `ALARM …` and exit 3 like those of the signer tool (3e, 4c); every other holder code with exit 1. */
const ALARMS: ReadonlySet<string> = new Set(["sealed-channel-key-mismatch", "sealed-first-use-mismatch"]);

function guarded(handler: (args: string[], io: CommandIo) => Promise<number>): OpsHandler {
  return async (args, io) => {
    try {
      return await handler(args, io);
    } catch (error) {
      if (!(error instanceof HolderError)) throw error;
      if (!ALARMS.has(error.code)) throw new CommandError(error.code, error.detail);
      io.stderr(`ALARM ${error.code}: ${visible(error.detail)}\n`);
      return EXIT.verifyFailed;
    }
  };
}

function configOf(io: CommandIo, path: string | undefined, command: string): HolderConfig {
  if (path === undefined) throw new CommandUsageError(`keyholder ${command} needs --config <groundnote-holder.json>`);
  return loadHolderConfig(resolve(io.cwd, path));
}

function uid(): number {
  return process.getuid?.() ?? -1;
}

function runtimeOf(io: CommandIo, config: HolderConfig): HolderRuntime {
  return {
    config,
    signEnv: { HOME: io.home, ...(io.env.SSH_AUTH_SOCK === undefined ? {} : { SSH_AUTH_SOCK: io.env.SSH_AUTH_SOCK }) },
    log: jsonLogger(io.stderr),
    transport: httpsTransport(),
    now: () => new Date(),
    uid: uid(),
  };
}

async function run(args: string[], io: CommandIo): Promise<number> {
  const { values } = parseArgs({ args, strict: true, options: { config: { type: "string" } } });
  const config = configOf(io, values.config, "run");
  const controller = new AbortController();
  const end = (): void => {
    controller.abort();
  };
  process.once("SIGTERM", end);
  process.once("SIGINT", end);
  try {
    await runHolder(runtimeOf(io, config), controller.signal);
  } finally {
    process.off("SIGTERM", end);
    process.off("SIGINT", end);
  }
  return EXIT.ok;
}

async function firstUseCommand(args: string[], io: CommandIo): Promise<number> {
  const { values } = parseArgs({ args, strict: true, options: { ...JSON_FLAG, config: { type: "string" }, scope: { type: "string" }, expect: { type: "string" } } });
  const config = configOf(io, values.config, "first-use");
  const scope = ScopeName.safeParse(values.scope);
  if (!scope.success || values.expect === undefined) throw new CommandUsageError("keyholder first-use needs --scope <s> and --expect <file>");
  const expectation = readExpectation(resolve(io.cwd, values.expect), config.instance, scope.data);
  const report = await firstUse(runtimeOf(io, config), scope.data, (set) => {
    const result = compareFirstUse(set, expectation);
    if (result.unexpected.length === 0 && result.missing.length === 0) return;
    printMismatch(io, result);
    throw new HolderError("sealed-first-use-mismatch", "the chain differs from the expectation; nothing pinned");
  });
  emit(io, values.json, report, () => {
    for (const pin of report.pinned) io.stderr(`pinned ${pin.scope} ${pin.tier} epoch ${String(pin.epoch)} (${pin.ground})\n`);
    for (const alarm of report.alarms) io.stderr(`ALARM ${alarm.code}: ${alarm.scope}${alarm.tier === undefined ? "" : ` ${alarm.tier}`}${alarm.epoch === undefined ? "" : ` epoch ${String(alarm.epoch)}`}\n`);
  });
  return report.alarms.length > 0 ? EXIT.verifyFailed : EXIT.ok;
}

function stop(args: string[], io: CommandIo): Promise<number> {
  const { values } = parseArgs({ args, strict: true, options: { ...JSON_FLAG, config: { type: "string" }, reason: { type: "string" } } });
  const config = configOf(io, values.config, "stop");
  if (values.reason === undefined || values.reason.trim() === "") throw new CommandUsageError("keyholder stop needs --reason <text>");
  const name = addStop(config.state_dir, { reason: values.reason, by: "person", now: new Date() });
  emit(io, values.json, { stop: name }, () => {
    io.stderr(`stop set (${name}); the holder releases nothing until keyholder resume\n`);
  });
  return Promise.resolve(EXIT.ok);
}

async function resumeCommand(args: string[], io: CommandIo): Promise<number> {
  const { values } = parseArgs({ args, strict: true, options: { ...JSON_FLAG, config: { type: "string" } } });
  const config = configOf(io, values.config, "resume");
  const lifted = await resume({ dir: config.state_dir, instance: config.instance, holder: config.holder, now: new Date(), uid: uid(), host: holderHost(io.home, uid()), keygen: () => keygenOf(config) });
  const result = { ...lifted, integrity_gate: config.integrity_gate === true };
  emit(io, values.json, result, () => {
    io.stderr(`removed ${String(result.removed.length)} stops${result.fresh_lifted ? "; fresh state lifted" : ""}\n`);
    io.stderr(`${integrityLine(result)}\n`);
  });
  return EXIT.ok;
}

/** The gate as `resume` found it; the manifest's time is the signers' word, so it is made visible like every host string. */
function integrityLine(result: ResumeResult & { integrity_gate: boolean }): string {
  if (!result.integrity_gate) return "integrity gate off";
  if (result.manifest === null) return "integrity gate on; no manifest accepted";
  return `integrity gate on; manifest seq ${String(result.manifest.seq)} at ${visible(result.manifest.at)}`;
}

async function resetStateCommand(args: string[], io: CommandIo): Promise<number> {
  const { values } = parseArgs({ args, strict: true, options: { ...JSON_FLAG, config: { type: "string" } } });
  const config = configOf(io, values.config, "reset-state");
  const result = await resetState({ dir: config.state_dir, instance: config.instance, holder: config.holder, now: new Date(), uid: uid(), host: holderHost(io.home, uid()) });
  emit(io, values.json, result, () => {
    io.stderr(`new state ${result.state_id}, fresh${result.manifest_emptied ? "; manifest.json emptied, the next accepted manifest has no lower bound" : ""}; nothing is released until keyholder resume\n`);
  });
  return EXIT.ok;
}

export const HOLDER_COMMANDS: Readonly<Record<string, OpsHandler>> = {
  "keyholder run": guarded(run),
  "keyholder first-use": guarded(firstUseCommand),
  "keyholder stop": guarded(stop),
  "keyholder resume": guarded(resumeCommand),
  "keyholder reset-state": guarded(resetStateCommand),
};
