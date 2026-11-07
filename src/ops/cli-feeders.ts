import { parseArgs } from "node:util";
import { ScopeName } from "../config/file.js";
import { JSON_FLAG, none, one, required } from "./cli-args.js";
import { callOps, type OpsHandler } from "./cli-grants.js";
import { CommandError, CommandUsageError, emit, EXIT, renderHuman } from "./cli-io.js";
import { FeedersStatus, RefreshAnswer } from "./schemas.js";

/** `sources refresh` and `feeders status` over the ops socket (docs/feeders.md §16.3). */

/** Labels in the answer are foreign text: the human form is framed (D98). `unreachable` is exit 1, `deleted` exit 0, since nothing is removed. */
const sourcesRefresh: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, scope: { type: "string" } } });
  const id = one(positionals, "<source-id>");
  const scope = ScopeName.safeParse(required(values.scope, "--scope"));
  if (!scope.success) throw new CommandUsageError("a valid scope name is required (--scope)");
  const parsed = RefreshAnswer.safeParse(await callOps(ops, "sourceRefresh", { params: { scope: scope.data, id } }));
  if (!parsed.success) throw new CommandError("unexpected-response", "refresh answer has an unknown shape");
  if (parsed.data.upstream === "unreachable") {
    throw new CommandError("upstream-unreachable", "the provider did not answer; the stored version stands", { error: "upstream-unreachable", ...parsed.data });
  }
  emit(io, values.json, parsed.data, () => {
    renderHuman(io, parsed.data);
  });
  return EXIT.ok;
};

const feedersStatus: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG } });
  none(positionals);
  const parsed = FeedersStatus.safeParse(await callOps(ops, "feedersStatus"));
  if (!parsed.success) throw new CommandError("unexpected-response", "status answer has an unknown shape");
  emit(io, values.json, parsed.data, () => {
    renderHuman(io, parsed.data);
  });
  return EXIT.ok;
};

export const FEEDER_COMMANDS: Readonly<Record<string, OpsHandler>> = {
  "sources refresh": sourcesRefresh,
  "feeders status": feedersStatus,
};
