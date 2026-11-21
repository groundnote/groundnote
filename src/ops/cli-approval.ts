import { parseArgs } from "node:util";
import { ScopeName } from "../domain/schemas.js";
import { ApprovalRerunAnswer, BrakeReleaseAnswer, BrakeReleaseRequest } from "../trust/rerun-schemas.js";
import { JSON_FLAG, one } from "./cli-args.js";
import { callOps, type OpsHandler } from "./cli-grants.js";
import { CommandError, CommandUsageError, emit, EXIT, visible } from "./cli-io.js";
import { EXIT_NEEDS_TERMINAL } from "./cli-trust.js";

/**
 * `groundnote approval rerun <scope> [--dry-run] [--after <seq>] [--json]` (approval-modes.md §2, third exception, D455):
 * the open proposals of one scope that were never decided are classified again under its current settings, through the
 * ops route. `--dry-run` stores nothing and names what the real run of the same page would adopt, and for the held ones
 * their reasons under the current ruleset (D464).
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
    // The held proposals' reasons under the current ruleset; their stored classification keeps the old ones (D464).
    for (const [exception, count] of Object.entries(answer.held_exceptions)) io.stdout(`now held ${String(count)}: exception ${visible(exception)}\n`);
    if (answer.held_without_exception > 0) io.stdout(`now held ${String(answer.held_without_exception)}: no exception\n`);
    for (const [pattern, count] of Object.entries(answer.held_patterns)) io.stdout(`now held ${String(count)}: pattern ${visible(pattern)}\n`);
  });
  return EXIT.ok;
};

/**
 * `groundnote approval brake release <scope> --as <email> --reason <text> [--json]` (D458): the operator, in person at
 * their own terminal, lifts the engaged sample brake through the ops route. `--as` names their own person grant with
 * `decide`. As for `rule attest`, a terminal on stdin, stdout and stderr and the typed scope are a hurdle against an
 * agent in the operator's shell, also with `--json`; no boundary, since whoever holds the ops token is the operator.
 */
const brakeRelease: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, as: { type: "string" }, reason: { type: "string" } } });
  // The CLI reads two words as a command, so `release` is the first argument of `approval brake`.
  const [action, ...rest] = positionals;
  if (action !== "release") throw new CommandUsageError("groundnote approval brake needs: release <scope>");
  const scope = ScopeName.safeParse(one(rest, "<scope>"));
  if (!scope.success) throw new CommandUsageError("a valid scope name is required");
  if (values.as === undefined || !BrakeReleaseRequest.shape.as.safeParse(values.as).success) throw new CommandUsageError("--as <email> names your own person grant with decide");
  if (values.reason === undefined || values.reason.trim() === "") throw new CommandUsageError("--reason <text> says why the brake may be released");
  if (!io.stdin.isTTY || io.stdoutIsTTY !== true || io.stderrIsTTY !== true) {
    io.stderr("release-needs-terminal: approval brake release needs a person at a terminal on stdin, stdout and stderr; nothing was written\n");
    return EXIT_NEEDS_TERMINAL;
  }
  const typed = await io.stdin.readLine(`type the scope ${scope.data} to release its sample brake as ${values.as}: `);
  if (typed.trim() !== scope.data) throw new CommandError("not-released", "the typed scope does not match; nothing was written");
  const answer = BrakeReleaseAnswer.parse(await callOps(ops, "approvalBrakeRelease", { params: { scope: scope.data }, body: { as: values.as, reason: values.reason } }));
  emit(io, values.json, answer, () => {
    io.stderr(`brake of ${answer.scope} released at ${answer.released_at} (${String(answer.wrong)} of ${String(answer.judged)} judged were wrong); it engages again at the next verdict that trips it\n`);
  });
  return EXIT.ok;
};

export const APPROVAL_COMMANDS: Readonly<Record<string, OpsHandler>> = {
  "approval rerun": approvalRerun,
  "approval brake": brakeRelease,
};
