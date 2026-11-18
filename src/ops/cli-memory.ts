import { callOps, type OpsHandler } from "./cli-grants.js";
import type { OpsCall } from "./cli-io.js";
import { evalCheck, evalRun, evalStatus, evalUse, type EvalCalls } from "./cli-eval.js";
import { extractionCommands } from "./cli-extraction.js";
import { parseArgs } from "node:util";
import { JSON_FLAG } from "./cli-args.js";
import { CommandError, CommandUsageError, emit, EXIT, visible } from "./cli-io.js";
import { NotionVerification } from "./schemas.js";

/** `notion verification [--json]`: the token Notion sent, to enter once in Notion's subscription dialog. */
const notionVerification: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG } });
  if (positionals.length > 0) throw new CommandUsageError(`unexpected argument ${positionals[0] ?? ""}`);
  const parsed = NotionVerification.safeParse(await callOps(ops, "notionVerification"));
  if (!parsed.success) throw new CommandError("unexpected-response", "verification answer has an unknown shape");
  emit(io, values.json, parsed.data, () => {
    if (parsed.data.connectors.length === 0) io.stderr("no verification token waits\n");
    // Host text on stdout: made visible like on stderr, so it can neither steer the terminal nor reorder the line.
    for (const c of parsed.data.connectors) io.stdout(`${visible(c.connector)}\t${visible(c.token)}\t${visible(c.received_at)}\n`);
  });
  return EXIT.ok;
};

function evalCalls(ops: () => OpsCall): EvalCalls {
  return {
    run: (body) => callOps(ops, "evalRun", { body }),
    use: (body) => callOps(ops, "evalUse", { body }),
    status: () => callOps(ops, "evalStatus"),
    check: (body) => callOps(ops, "evalCheck", { body }),
  };
}

/** The memory phase over the ops socket: `extraction status|backfill` and `eval run|status|check`. */
export const MEMORY_COMMANDS: Readonly<Record<string, OpsHandler>> = {
  ...extractionCommands({ status: "extractionStatus", backfill: "extractionBackfill" }),
  "eval run": (args, io, ops) => evalRun(args, io, evalCalls(ops)),
  "eval status": (args, io, ops) => evalStatus(args, io, evalCalls(ops)),
  "eval check": (args, io, ops) => evalCheck(args, io, evalCalls(ops)),
  "eval nutzen": (args, io, ops) => evalUse(args, io, evalCalls(ops)),
  "notion verification": notionVerification,
};
