import { homedir } from "node:os";
import { spawnRunner, type Runner } from "../backup/runner.js";
import type { RawEnv } from "../config/env.js";
import { MAINTENANCE_COMMANDS } from "./cli-commands.js";
import { KEY_COMMANDS } from "./cli-keys.js";
import { FEEDER_COMMANDS } from "./cli-feeders.js";
import { MEMORY_COMMANDS } from "./cli-memory.js";
import { MODEL_COMMANDS } from "./cli-model.js";
import { LOCAL_COMMANDS } from "./cli-config.js";
import { OPS_COMMANDS, type OpsHandler } from "./cli-grants.js";
import { commandHelp, generalHelp } from "./cli-help.js";
import { CommandError, CommandUsageError, EXIT, isParseArgsError, jsonLine, renderHuman, type CommandIo, type OpsCall, type Stdin, visible } from "./cli-io.js";
import { opsCaller } from "./cli-ops-client.js";
import { READ_COMMANDS } from "./cli-read.js";
import { HOLDER_COMMANDS } from "./cli-holder.js";
import { KEYHOLDER_COMMANDS } from "./cli-keyholder.js";
import { SEALED_COMMANDS } from "./cli-sealed.js";
import { SETUP_COMMANDS } from "./cli-setup.js";
import { VECTOR_INDEX_COMMANDS } from "./cli-vector-index.js";
import { processStdin } from "./cli-stdin.js";
import { WRITE_COMMANDS } from "./cli-write.js";

export interface CliIo {
  env: RawEnv;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  serve: () => Promise<void>;
  /** Injected in tests; the bin entry passes the real ones. */
  fetch?: typeof fetch;
  runner?: Runner;
  cwd?: string;
  home?: string;
  stdin?: Stdin;
  /** Whether stdout is a terminal, from the bin entry; absent counts as none. */
  stdoutIsTTY?: boolean;
  /** Whether stderr is a terminal, from the bin entry; absent counts as none. */
  stderrIsTTY?: boolean;
  ops?: OpsCall;
  sleep?: (ms: number) => Promise<void>;
}

/** Every command by name (cli.md §2); the architecture test checks that no name confirms, rejects, reviews or decides. */
const COMMANDS: Readonly<Record<string, OpsHandler>> = {
  ...READ_COMMANDS,
  ...WRITE_COMMANDS,
  ...LOCAL_COMMANDS,
  ...OPS_COMMANDS,
  ...SETUP_COMMANDS,
  ...MAINTENANCE_COMMANDS,
  ...MODEL_COMMANDS,
  ...VECTOR_INDEX_COMMANDS,
  ...KEY_COMMANDS,
  ...FEEDER_COMMANDS,
  ...MEMORY_COMMANDS,
  ...SEALED_COMMANDS,
  ...KEYHOLDER_COMMANDS,
  ...HOLDER_COMMANDS,
};

export const COMMAND_NAMES: readonly string[] = [...Object.keys(COMMANDS), "serve", "help"];

const GROUPS: ReadonlySet<string> = new Set(Object.keys(COMMANDS).flatMap((name) => (name.includes(" ") ? [name.split(" ")[0] ?? ""] : [])));

function lookup(argv: readonly string[]): { name: string; args: string[] } {
  const [first = "", second] = argv;
  const two = `${first} ${second ?? ""}`;
  if (second !== undefined && Object.hasOwn(COMMANDS, two)) return { name: two, args: argv.slice(2) };
  if (Object.hasOwn(COMMANDS, first) && !GROUPS.has(first)) return { name: first, args: argv.slice(1) };
  if (first === "grant") throw new CommandUsageError("use groundnote grants …", "renamed");
  if (GROUPS.has(first)) {
    const subs = Object.keys(COMMANDS).filter((n) => n.startsWith(`${first} `)).map((n) => n.slice(first.length + 1));
    throw new CommandUsageError(`groundnote ${first} needs one of: ${subs.join(", ")}`);
  }
  throw new CommandUsageError(`unknown command ${first}`);
}

/** Prints a failure: `<code>: <message>` on stderr, the error body on stdout under `--json`; returns the exit code. */
function report(io: CommandIo, json: boolean, name: string | undefined, error: unknown): number {
  if (error instanceof CommandUsageError || isParseArgsError(error)) {
    const code = error instanceof CommandUsageError ? error.code : "usage";
    const issues = error instanceof CommandUsageError ? error.issues : [];
    io.stderr(`${code}: ${error.message}\n`);
    for (const issue of issues) io.stderr(`  ${issue.path.map(String).join(".") || "(body)"}: ${issue.message}\n`);
    io.stderr(name === undefined ? "see groundnote help\n" : (commandHelp(name)?.split("\n\n")[0] ?? "").concat("\n"));
    const body = error instanceof CommandUsageError ? error.body : undefined;
    if (json) io.stdout(`${jsonLine(body ?? { error: code, message: error.message, ...(issues.length > 0 ? { issues } : {}) })}\n`);
    return EXIT.usage;
  }
  if (error instanceof CommandError) {
    // Code and message may come from a host's answer: made visible, so they cannot steer the terminal (S1 of 4e-4).
    io.stderr(`${visible(error.code)}: ${visible(error.message)}\n`);
    const extra = Object.fromEntries(Object.entries(error.body ?? {}).filter(([key]) => key !== "error" && key !== "message"));
    // Server text such as `remedy` and `next` of graph errors; framed like any answer (invariant 11).
    if (!json && Object.keys(extra).length > 0) renderHuman(io, extra);
    if (json) io.stdout(`${jsonLine(error.body ?? { error: error.code, message: error.message })}\n`);
    return EXIT.failed;
  }
  throw error;
}

/** One invocation without `serve`: help, dispatch, and the mapping of failures to exit codes 1 and 2. */
export async function runCommand(given: readonly string[], io: CommandIo, ops: () => OpsCall): Promise<number> {
  const argv = given[0] === "--version" || given[0] === "-V" ? ["version", ...given.slice(1)] : given;
  const json = argv.includes("--json");
  if (argv.length === 0) {
    io.stderr(generalHelp());
    return EXIT.usage;
  }
  if (argv[0] === "help" || argv[0] === "--help" || argv[0] === "-h") {
    if (argv.length === 1) {
      io.stderr(generalHelp());
      return EXIT.ok;
    }
    const help = commandHelp(argv.slice(1).join(" "));
    if (help !== undefined) {
      io.stderr(help);
      return EXIT.ok;
    }
    return report(io, json, undefined, new CommandUsageError(`no help for ${argv.slice(1).join(" ")}`));
  }
  let name: string | undefined;
  try {
    const found = lookup(argv);
    name = found.name;
    const run = COMMANDS[found.name];
    if (run === undefined) throw new CommandUsageError(`unknown command ${found.name}`);
    if (found.args.includes("--help") || found.args.includes("-h")) {
      io.stderr(commandHelp(found.name) ?? generalHelp());
      return EXIT.ok;
    }
    return await run(found.args, io, ops);
  } catch (error) {
    return report(io, json, name, error);
  }
}

/** Runs one CLI invocation; returns the exit code. stdout only carries what cli.md §1 allows. */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  if (argv[0] === "serve") {
    if (argv.length === 1) {
      await io.serve();
      return EXIT.ok;
    }
    io.stderr(commandHelp("serve") ?? "");
    return argv.includes("--help") || argv.includes("-h") ? EXIT.ok : EXIT.usage;
  }
  const commandIo: CommandIo = {
    env: io.env,
    stdout: io.stdout,
    stderr: io.stderr,
    fetch: io.fetch ?? globalThis.fetch,
    runner: io.runner ?? spawnRunner,
    cwd: io.cwd ?? process.cwd(),
    home: io.home ?? homedir(),
    stdin: io.stdin ?? processStdin(io.stderr),
    ...(io.stdoutIsTTY === undefined ? {} : { stdoutIsTTY: io.stdoutIsTTY }),
    ...(io.stderrIsTTY === undefined ? {} : { stderrIsTTY: io.stderrIsTTY }),
    ...(io.sleep === undefined ? {} : { sleep: io.sleep }),
  };
  return runCommand(argv, commandIo, () => io.ops ?? opsCaller(io.env));
}
