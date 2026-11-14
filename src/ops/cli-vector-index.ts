import { parseArgs } from "node:util";
import { z } from "zod";
import { ScopeName } from "../config/file.js";
import { JSON_FLAG, none } from "./cli-args.js";
import { callOps, type OpsHandler } from "./cli-grants.js";
import { CommandError, CommandUsageError, emit, EXIT, visible } from "./cli-io.js";

const Rebuilt = z.object({ scope: z.string(), model: z.string(), queued: z.number().int() });
const Status = z.array(
  z.object({
    scope: z.string(),
    model: z.string(),
    total: z.number().int(),
    embedded: z.number().int(),
    other_model: z.number().int(),
    running: z.boolean(),
    last_error: z.string().nullable(),
  }),
);

/** `groundnote vector-index rebuild --scope <s> [--json]` (docs/search/stages-b-c.md §10), over the ops socket. */
const rebuild: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, scope: { type: "string" } } });
  none(positionals);
  const scope = ScopeName.safeParse(values.scope);
  if (!scope.success) throw new CommandUsageError("vector-index rebuild needs --scope <scope>");
  const parsed = Rebuilt.safeParse(await callOps(ops, "vectorIndexRebuild", { params: { scope: scope.data }, body: {} }));
  if (!parsed.success) throw new CommandError("unexpected-response", "rebuild answer has an unknown shape");
  emit(io, values.json, parsed.data, () => {
    io.stderr(`rebuilding ${visible(parsed.data.scope)} with ${visible(parsed.data.model)}: ${String(parsed.data.queued)} rules queued\n`);
  });
  return EXIT.ok;
};

/** `groundnote vector-index status [--json]`: one line per scope where stage b may run. */
const status: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG } });
  none(positionals);
  const parsed = Status.safeParse(await callOps(ops, "vectorIndexStatus"));
  if (!parsed.success) throw new CommandError("unexpected-response", "status answer has an unknown shape");
  emit(io, values.json, parsed.data, () => {
    if (parsed.data.length === 0) io.stderr("stage b is off or no scope allows provider local\n");
    for (const s of parsed.data) {
      const error = s.last_error === null ? "" : `, last error: ${visible(s.last_error)}`;
      io.stderr(`${visible(s.scope)} ${visible(s.model)}: ${String(s.embedded)} of ${String(s.total)} embedded, ${String(s.other_model)} of another model${s.running ? ", running" : ""}${error}\n`);
    }
  });
  return EXIT.ok;
};

export const VECTOR_INDEX_COMMANDS: Readonly<Record<string, OpsHandler>> = {
  "vector-index rebuild": rebuild,
  "vector-index status": status,
};
