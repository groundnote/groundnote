import { parseArgs } from "node:util";
import { ScopeName } from "../config/file.js";
import { BackfillAnswer, type BackfillRequest, ExtractionStatus } from "../extraction/ops-schemas.js";
import { JSON_FLAG, one } from "./cli-args.js";
import { callOps, type OpsHandler } from "./cli-grants.js";
import { CommandError, CommandUsageError, emit, EXIT, renderHuman } from "./cli-io.js";
import type { RouteName } from "./cli-routes.js";

/**
 * `extraction status <scope>` and `extraction backfill <scope> [--expired | --cut] [--dry-run]` over the ops socket (docs/memory.md §2).
 * The route table belongs to the integration, which passes the names of the two routes it adds.
 */

function scopeOf(positionals: string[]): string {
  const scope = ScopeName.safeParse(one(positionals, "<scope>"));
  if (!scope.success) throw new CommandUsageError("a valid scope name is required");
  return scope.data;
}

export function extractionCommands(routes: { status: RouteName; backfill: RouteName }): Readonly<Record<string, OpsHandler>> {
  const status: OpsHandler = async (args, io, ops) => {
    const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG } });
    const parsed = ExtractionStatus.safeParse(await callOps(ops, routes.status, { params: { scope: scopeOf(positionals) } }));
    if (!parsed.success) throw new CommandError("unexpected-response", "status answer has an unknown shape");
    emit(io, values.json, parsed.data, () => {
      renderHuman(io, parsed.data);
    });
    return parsed.data.overdue > 0 ? EXIT.failed : EXIT.ok;
  };
  const backfill: OpsHandler = async (args, io, ops) => {
    const { values, positionals } = parseArgs({
      args,
      strict: true,
      allowPositionals: true,
      options: { ...JSON_FLAG, expired: { type: "boolean" }, cut: { type: "boolean" }, "dry-run": { type: "boolean" } },
    });
    if (values.cut === true && values.expired === true) throw new CommandUsageError("--cut queues only the versions read in part; run --expired on its own");
    const body: BackfillRequest = {
      ...(values.expired === true ? { expired: true } : {}),
      ...(values.cut === true ? { cut: true } : {}),
      ...(values["dry-run"] === true ? { dry_run: true } : {}),
    };
    const parsed = BackfillAnswer.safeParse(await callOps(ops, routes.backfill, { params: { scope: scopeOf(positionals) }, body }));
    if (!parsed.success) throw new CommandError("unexpected-response", "backfill answer has an unknown shape");
    emit(io, values.json, parsed.data, () => {
      renderHuman(io, parsed.data);
    });
    return EXIT.ok;
  };
  return { "extraction status": status, "extraction backfill": backfill };
}
