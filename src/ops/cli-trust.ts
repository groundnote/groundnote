import { parseArgs } from "node:util";
import { z } from "zod";
import { parseRuleRef, scopeOfRuleId } from "../domain/ids.js";
import { RuleRefInput, ScopeName } from "../domain/schemas.js";
import { TRUST_LIMIT } from "../trust/schemas.js";
import { apiCredential } from "./cli-credentials.js";
import { callOps, type OpsHandler } from "./cli-grants.js";
import { callApi } from "./cli-http.js";
import { CommandError, CommandUsageError, EXIT, visible, type CommandIo } from "./cli-io.js";

/*
 * `groundnote rule attest` (architecture.md §17.6 "CLI (V3b)", check 2): the operator confirms one statement on use at a
 * terminal. Shown first, then the rule id typed back; no `--yes` and no `--json`, so a session that runs commands
 * without a terminal, an agent's among them, cannot attest.
 */

/** Exit code without a terminal on stdin and stdout (EX_USAGE of sysexits): nothing was read or written. */
export const EXIT_NEEDS_TERMINAL = 64;

const ShownVersion = z.object({
  ref: z.string(),
  version: z.number().int(),
  kind: z.string(),
  statement: z.string(),
  said_at: z.string(),
  source: z.object({ kind: z.string(), id: z.string(), quote: z.string() }),
});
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

async function shownVersion(io: CommandIo, id: string, version: number): Promise<z.infer<typeof ShownVersion>> {
  const reply = await callApi(io, apiCredential(io), "rule", { params: { id }, query: { version: String(version) } });
  const parsed = RuleAnswer.safeParse(reply.body);
  const shown = parsed.success ? parsed.data.versions.find((v) => v.version === version) : undefined;
  if (shown === undefined) throw new CommandError("not-attestable", `${id}@${String(version)} has no readable version (erased or unknown)`);
  return shown;
}

/** Statement and quote are foreign text: every control, bidi or invisible code point is shown as `[U+XXXX]`. */
function show(io: CommandIo, shown: z.infer<typeof ShownVersion>): void {
  io.stderr(`${visible(shown.ref)} (${visible(shown.kind)}, said ${visible(shown.said_at)})\n`);
  io.stderr(`source: ${visible(shown.source.kind)} ${visible(shown.source.id)}\n`);
  io.stderr(`statement (foreign text): ${visible(shown.statement)}\n`);
  io.stderr(`quote (foreign text): ${visible(shown.source.quote)}\n`);
  io.stderr(`${TRUST_LIMIT}\n`);
}

const ruleAttest: OpsHandler = async (args, io, ops) => {
  const request = attestArgs(args);
  if (!io.stdin.isTTY || io.stdoutIsTTY !== true) {
    io.stderr("attest-needs-terminal: rule attest needs a person at a terminal on stdin and stdout; nothing was written\n");
    return EXIT_NEEDS_TERMINAL;
  }
  const shown = await shownVersion(io, request.id, request.version);
  show(io, shown);
  const typed = await io.stdin.readLine(`type the rule id ${request.id} to attest it as ${request.as}: `);
  if (typed.trim() !== request.id) throw new CommandError("not-attested", "the typed id does not match; nothing was written");
  const answer = AttestAnswer.parse(
    await callOps(ops, "ruleAttest", { params: { scope: request.scope, id: request.id }, body: { version: request.version, quote: shown.source.quote, as: request.as } }),
  );
  const ask = answer.ask_id === null ? "" : `, ask ${String(answer.ask_id)} closed`;
  io.stderr(`attested ${visible(answer.ref)}: trust ${visible(answer.trust.level)} (${visible(answer.trust.basis ?? "none")})${ask}\n`);
  return EXIT.ok;
};

export const TRUST_COMMANDS: Readonly<Record<string, OpsHandler>> = {
  "rule attest": ruleAttest,
};
