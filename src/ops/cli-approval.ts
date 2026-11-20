import { parseArgs } from "node:util";
import { ScopeName } from "../domain/schemas.js";
import { ApprovalRerunAnswer } from "../trust/rerun-schemas.js";
import { JSON_FLAG, one } from "./cli-args.js";
import { callOps, type OpsHandler } from "./cli-grants.js";
import { CommandUsageError, emit, EXIT, visible } from "./cli-io.js";

/**
 * `groundnote approval rerun <scope> [--dry-run] [--after <seq>] [--json]` (approval-modes.md §2, third exception, D455):
 * the open proposals of one scope that were never decided are classified again under its current settings, through the
 * ops route. `--dry-run` stores nothing and names what the real run of the same page would adopt.
 */
const approvalRerun: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, after: { type: "string" }, "dry-run": { type: "boolean" } } });
  const scope = ScopeName.safeParse(one(positionals, "<scope>"));
  if (!scope.success) throw new CommandUsageError("a valid scope name is required");
  if (values.after !== undefined && !/^\d{1,15}$/.test(values.after)) throw new CommandUsageError("--after takes the next_after of the previous run");
  const after = values.after === undefined ? 0 : Number(values.after);
  const dryRun = values["dry-run"] === true;
  const answer = ApprovalRerunAnswer.parse(await callOps(ops, "approvalRerun", { params: { scope: scope.data }, body: { after, dry_run: dryRun } }));
  emit(io, values.json, answer, () => {
    const verb = answer.dry_run ? "would adopt" : "adopted";
    const manual = answer.mode === "manual" ? " (mode manual: only a trust ground adopts)" : "";
    const more = answer.next_after === null ? "" : `, more remain: run it again with --after ${String(answer.next_after)}`;
    const run = answer.run === null ? "dry run, nothing stored" : `run ${String(answer.run)}`;
    io.stderr(`${run}: ${String(answer.examined)} open proposals read, ${String(answer.adopted.length)} ${verb}${manual}${more}\n`);
    for (const ref of answer.adopted) io.stdout(`${verb} ${visible(ref)}\n`);
    for (const [basis, count] of Object.entries(answer.adopted_by)) io.stdout(`by ${visible(basis)}: ${String(count)}\n`);
    for (const [basis, count] of Object.entries(answer.held)) io.stdout(`held ${String(count)}: ${visible(basis)}\n`);
  });
  return EXIT.ok;
};

export const APPROVAL_COMMANDS: Readonly<Record<string, OpsHandler>> = {
  "approval rerun": approvalRerun,
};
