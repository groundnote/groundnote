import { parseArgs } from "node:util";
import { z } from "zod";
import { parseRuleRef, scopeOfRuleId } from "../domain/ids.js";
import { RuleRefInput, ScopeName } from "../domain/schemas.js";
import { annotateForeign } from "../security/model-output.js";
import { TRUST_LIMIT } from "../trust/schemas.js";
import { TrustRerunAnswer } from "../trust/rerun-schemas.js";
import { WeeklyList } from "../trust/weekly-schemas.js";
import { JSON_FLAG, one } from "./cli-args.js";
import { apiCredential } from "./cli-credentials.js";
import { callOps, type OpsHandler } from "./cli-grants.js";
import { callApi } from "./cli-http.js";
import { CommandError, CommandUsageError, emit, EXIT, renderHuman, visible, type CommandIo } from "./cli-io.js";

/*
 * `groundnote rule attest` (architecture.md §17.6 "CLI (V3b)", check 2): the operator confirms one statement on use at a
 * terminal. Shown first, then the rule id typed back; no `--yes` and no `--json`. The terminal check is a hurdle against
 * runs without one, not a boundary: a pseudo-terminal or a direct POST to the ops socket passes it, and whoever holds
 * the ops token is the operator by definition (section 11, residual R5). Agents never run this command.
 */

/** Exit code without a terminal on stdin, stdout and stderr (EX_USAGE of sysexits): nothing was read or written. */
export const EXIT_NEEDS_TERMINAL = 64;

const ShownVersion = z.object({
  ref: z.string(),
  version: z.number().int(),
  kind: z.string(),
  statement: z.string(),
  said_at: z.string(),
  reason: z.string(),
  changed_by: z.string(),
  source: z.object({ kind: z.string(), id: z.string(), quote: z.string() }),
});
type ShownVersion = z.infer<typeof ShownVersion>;
interface Shown {
  version: ShownVersion;
  /** Version 1, which names who filed the statement and through which channel. */
  filed: ShownVersion | undefined;
}
const RuleAnswer = z.object({ versions: z.array(ShownVersion) });

const AttestAnswer = z.object({
  ref: z.string(),
  trust: z.object({ level: z.string(), basis: z.string().nullable() }),
  decided_at: z.string(),
  ask_id: z.number().int().nullable(),
});

function attestArgs(args: string[]): { scope: string; id: string; version: number; as: string } {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { as: { type: "string" } } });
  if (positionals.length !== 2) throw new CommandUsageError("rule attest needs <scope> <id>@<n>");
  const scope = ScopeName.safeParse(positionals[0]);
  if (!scope.success) throw new CommandUsageError("a valid scope name is required");
  const input = RuleRefInput.safeParse(positionals[1]);
  const ref = input.success ? parseRuleRef(input.data) : null;
  if (ref?.version === null || ref === null) throw new CommandUsageError("rule attest needs <id>@<n>, the version you read");
  if (scopeOfRuleId(ref.id) !== scope.data) throw new CommandUsageError(`${ref.id} is not a rule of ${scope.data}`);
  const as = z.email().safeParse(values.as);
  if (!as.success) throw new CommandUsageError("--as <email> names the person grant that attests");
  return { scope: scope.data, id: ref.id, version: ref.version, as: as.data };
}

async function shownVersion(io: CommandIo, id: string, version: number): Promise<Shown> {
  const reply = await callApi(io, apiCredential(io), "rule", { params: { id }, query: { version: String(version) } });
  const parsed = RuleAnswer.safeParse(reply.body);
  const shown = parsed.success ? parsed.data.versions.find((v) => v.version === version) : undefined;
  if (!parsed.success || shown === undefined) throw new CommandError("not-attestable", `${id}@${String(version)} has no readable version (erased or unknown)`);
  return { version: shown, filed: parsed.data.versions.find((v) => v.version === 1) };
}

/** Who filed a manual statement and through which channel, from version 1 (`proposed via <channel>`), as the approval page says it. */
function filedBy(filed: ShownVersion | undefined): string {
  if (filed === undefined) return "filed by an unknown grant";
  const channel = /^proposed via ([a-z]+)$/.exec(filed.reason)?.[1] ?? "an unknown channel";
  return `filed by ${visible(filed.changed_by)} via ${channel}`;
}

/** Statement and quote are foreign text: every control, bidi or invisible code point is shown as `[U+XXXX]`. */
function show(io: CommandIo, { version: shown, filed }: Shown): void {
  io.stderr(`${visible(shown.ref)} (${visible(shown.kind)}, said ${visible(shown.said_at)})\n`);
  io.stderr(`source: ${visible(shown.source.kind)} ${visible(shown.source.id)}\n`);
  // A manual statement has no stored source: its quote is the proposer's own text (SECURITY.md, approval page).
  if (shown.source.kind === "manual") io.stderr(`unchecked: the quote was not checked against a source; ${filedBy(filed)}\n`);
  io.stderr(`statement (foreign text): ${visible(shown.statement)}\n`);
  io.stderr(`quote (foreign text): ${visible(shown.source.quote)}\n`);
  io.stderr(`${TRUST_LIMIT}\n`);
}

const ruleAttest: OpsHandler = async (args, io, ops) => {
  const request = attestArgs(args);
  // The statement is shown on stderr and the id read from stdin: both, and stdout, must be the terminal.
  if (!io.stdin.isTTY || io.stdoutIsTTY !== true || io.stderrIsTTY !== true) {
    io.stderr("attest-needs-terminal: rule attest needs a person at a terminal on stdin, stdout and stderr; nothing was written\n");
    return EXIT_NEEDS_TERMINAL;
  }
  const loaded = await shownVersion(io, request.id, request.version);
  show(io, loaded);
  const shown = loaded.version;
  const typed = await io.stdin.readLine(`type the rule id ${request.id} to attest it as ${request.as}: `);
  if (typed.trim() !== request.id) throw new CommandError("not-attested", "the typed id does not match; nothing was written");
  const answer = AttestAnswer.parse(
    await callOps(ops, "ruleAttest", { params: { scope: request.scope, id: request.id }, body: { version: request.version, quote: shown.source.quote, as: request.as } }),
  );
  const ask = answer.ask_id === null ? "" : `, ask ${String(answer.ask_id)} closed`;
  io.stderr(`attested ${visible(answer.ref)}: trust ${visible(answer.trust.level)} (${visible(answer.trust.basis ?? "none")})${ask}\n`);
  return EXIT.ok;
};

/**
 * `groundnote trust weekly <scope> [--json]` (§17.7, V4): the weekly list of one scope through the ops route. The human
 * form frames statement, quote and source as foreign text, as on MCP (invariant 11).
 */
const trustWeekly: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG } });
  const scope = ScopeName.safeParse(one(positionals, "<scope>"));
  if (!scope.success) throw new CommandUsageError("a valid scope name is required");
  const list = WeeklyList.parse(await callOps(ops, "trustWeekly", { query: { scope: scope.data } }));
  emit(io, values.json, list, () => {
    // The sample and an engaged brake are shown with an empty list too (#409 R6): the brake holds every adoption by mode.
    if (list.items.length === 0 && list.sample.length === 0 && list.brakes.every((b) => !b.engaged)) io.stderr(`no unconfirmed statement of ${scope.data} was used since ${list.since}\n`);
    else renderHuman(io, annotateForeign(list));
    // D465: what each discard policy rejected, in all and in the window of the list.
    for (const policy of list.discard_policies ?? []) io.stderr(`discard policy ${String(policy.id)} (${policy.state}): rejected ${String(policy.applied)}, ${String(policy.applied_since)} since ${list.since}\n`);
  });
  return EXIT.ok;
};

/**
 * `groundnote trust rerun <scope> [--json]` (§17.5, V7c): the trust follow-up of one scope through the ops route. Adopts
 * only what a ground carries now; the counts per reason say why the rest stays.
 */
const trustRerun: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, after: { type: "string" } } });
  const scope = ScopeName.safeParse(one(positionals, "<scope>"));
  if (!scope.success) throw new CommandUsageError("a valid scope name is required");
  if (values.after !== undefined && !/^\d{1,15}$/.test(values.after)) throw new CommandUsageError("--after takes the next_after of the previous run");
  const after = values.after === undefined ? 0 : Number(values.after);
  const answer = TrustRerunAnswer.parse(await callOps(ops, "trustRerun", { params: { scope: scope.data }, body: { after } }));
  emit(io, values.json, answer, () => {
    if (answer.grounds.length === 0) {
      io.stderr(`no trust ground is switched on in ${scope.data}; nothing was read\n`);
      return;
    }
    const more = answer.next_after === null ? "" : `, more remain: run it again with --after ${String(answer.next_after)}`;
    io.stderr(`${String(answer.examined)} open proposals read, ${String(answer.adopted.length)} adopted${more}\n`);
    for (const ref of answer.adopted) io.stdout(`adopted ${visible(ref)}\n`);
    for (const [reason, count] of Object.entries(answer.held)) io.stdout(`held ${String(count)}: ${visible(reason)}\n`);
  });
  return EXIT.ok;
};

export const TRUST_COMMANDS: Readonly<Record<string, OpsHandler>> = {
  "rule attest": ruleAttest,
  "trust weekly": trustWeekly,
  "trust rerun": trustRerun,
};
