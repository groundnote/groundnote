import { parseArgs } from "node:util";
import { SAMPLE_JUDGE_STALE_DAYS, SampleJudgeStatus } from "../contracts/sample-judge.js";
import { ScopeName } from "../domain/schemas.js";
import { ApprovalRejudgeAnswer, ApprovalRerunAnswer, BrakeReleaseAnswer, BrakeReleaseRequest, type HeldDuplicates } from "../trust/rerun-schemas.js";
import { DiscardApplyAnswer, DiscardFilter, DiscardPolicyList, DiscardPolicyPreview, DiscardPolicyState, DiscardRevokeRequest } from "../trust/discard-schemas.js";
import { DISCARD_COUNT_MAX } from "../decision/policy/discard-match.js";
import { bottomK, SAMPLE_DEFAULT, SAMPLE_MAX, STANDING_HITS, StandingDiscardList, StandingDiscardState, StandingSampleAnswer, StandingSamplePage, type StandingHit } from "../trust/standing-discard.js";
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
    // D480: what the standing discard policy rejected, would reject, would reject once attested, and where it halted.
    for (const [hit, count] of Object.entries(answer.discarded)) io.stdout(`discarded ${String(count)}: ${hit}\n`);
    for (const [hit, count] of Object.entries(answer.would_discard)) io.stdout(`would discard ${String(count)}: ${hit}\n`);
    for (const [hit, count] of Object.entries(answer.would_discard_unattested)) io.stdout(`would discard once attested ${String(count)}: ${hit}\n`);
    for (const [halt, count] of Object.entries(answer.discard_held)) io.stdout(`discard halted ${String(count)}: ${halt}\n`);
    // The held proposals' reasons under the current ruleset; their stored classification keeps the old ones (D464).
    for (const [exception, count] of Object.entries(answer.held_exceptions)) io.stdout(`now held ${String(count)}: exception ${visible(exception)}\n`);
    if (answer.held_without_exception > 0) io.stdout(`now held ${String(answer.held_without_exception)}: no exception\n`);
    for (const [pattern, count] of Object.entries(answer.held_patterns)) io.stdout(`now held ${String(count)}: pattern ${visible(pattern)}\n`);
    for (const [site, count] of Object.entries(answer.held_doubt_sites)) io.stdout(`now held ${String(count)}: doubt site ${visible(site)}\n`);
    for (const [set, count] of Object.entries(answer.held_exception_sets)) io.stdout(`now held ${String(count)}: exceptions ${visible(set)}\n`);
    for (const [trigger, count] of Object.entries(answer.held_digit_runs.by_trigger)) io.stdout(`now held ${String(count)}: digit-run rule ${trigger}\n`);
    for (const [field, count] of Object.entries(answer.held_digit_runs.by_field)) io.stdout(`now held ${String(count)}: digit-run field ${visible(field)}\n`);
    // The measured duplicates (D481), never applied: fixed keys and counts.
    for (const [key, count] of duplicateLines(answer.held_duplicates)) if (count > 0) io.stdout(`measured ${String(count)}: ${key}\n`);
    // A measured candidate (D474), never applied: the classification above is r17's.
    const shadow = answer.digit_run_shadow;
    if (Object.keys(answer.held_digit_runs.by_trigger).length > 0) {
      io.stdout(`r18 candidate (measured, not applied): ${String(shadow.would_free)} would lose digit-run, ${String(shadow.would_leave_no_exception)} of them no exception left\n`);
    }
  });
  return EXIT.ok;
};

/** `held_duplicates` as flat keys, in the order of its schema. */
function duplicateLines(d: HeldDuplicates): [string, number][] {
  return [
    ...Object.entries(d.same).map(([k, n]): [string, number] => [`duplicate same|${k}`, n]),
    ...Object.entries(d.similar).map(([k, n]): [string, number] => [`duplicate similar|${k}`, n]),
    ...Object.entries(d.excluded).map(([k, n]): [string, number] => [`duplicate excluded ${k}`, n]),
    ["duplicate truncated", d.truncated],
    ["volume first", d.volume.first],
    ["volume any", d.volume.any],
    ...Object.entries(d.volume.excluded).map(([k, n]): [string, number] => [`volume excluded ${k}`, n]),
    ...Object.entries(d.union).map(([k, n]): [string, number] => [`union ${k}`, n]),
  ];
}

/** Exit 5: the rejudge halted before the end of its page (daily limit, half the grant's cap, the live judge first …). */
export const EXIT_REJUDGE_HALTED = 5;

/**
 * `groundnote approval rejudge <scope> [--dry-run] [--after <seq>] [--json]` (D470, #434 part B): the quote-support
 * judge asked again, through the ops route, for the open proposals that carry the kept `quote-support`. `--dry-run`
 * calls no judge and stores nothing: it counts the windows of the page and what their asks would cost. A halted run
 * names its reason and exits 5; the rejudge adopts nothing, a later `approval rerun` may.
 */
const approvalRejudge: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, after: { type: "string" }, "dry-run": { type: "boolean" } } });
  const scope = ScopeName.safeParse(one(positionals, "<scope>"));
  if (!scope.success) throw new CommandUsageError("a valid scope name is required");
  if (values.after !== undefined && !/^\d{1,15}$/.test(values.after)) throw new CommandUsageError("--after takes the next_after of the previous run");
  const after = values.after === undefined ? 0 : Number(values.after);
  const dryRun = values["dry-run"] === true;
  const answer = ApprovalRejudgeAnswer.parse(await callOps(ops, "approvalRejudge", { params: { scope: scope.data }, body: { after, dry_run: dryRun } }));
  emit(io, values.json, answer, () => {
    const run = answer.run === null ? "dry run, no judge called, nothing stored" : `run ${String(answer.run)}`;
    const verb = answer.dry_run ? "would ask the judge for" : "asked the judge for";
    const calls = answer.dry_run ? answer.estimate.calls : answer.judged;
    io.stderr(`${run}: ${String(answer.examined)} held proposals read, ${verb} ${String(calls)}, ${String(answer.supported.length)} now supported\n`);
    io.stdout(`windows: ${String(answer.windows.context)} with context, ${String(answer.windows.quote)} quote alone, ${String(answer.windows.attachment)} attachment (never judged)\n`);
    io.stdout(`cost: ${String(answer.estimate.input_tokens)} input tokens, ${answer.estimate.usd.toFixed(6)} USD${answer.dry_run ? " expected" : ""}\n`);
    io.stdout(`today (UTC): ${String(answer.judged_today)} of ${String(answer.daily_limit)} judge calls; grant spent ${(answer.budget_share * 100).toFixed(1)} % of its monthly cap\n`);
    if (answer.skipped_not_extraction > 0) io.stdout(`not asked ${String(answer.skipped_not_extraction)}: proposed by an agent, a person decides\n`);
    if (answer.left_selection > 0) io.stdout(`left the selection ${String(answer.left_selection)}: decided, erased, waiting or a new version before their call\n`);
    for (const ref of answer.supported) io.stdout(`supported ${visible(ref)}\n`);
    for (const [reason, count] of Object.entries(answer.held)) io.stdout(`still held ${String(count)}: ${visible(reason)}\n`);
    const where = answer.next_after === null ? "from the start" : `with --after ${String(answer.next_after)}`;
    if (answer.halted !== null) io.stderr(`${answer.dry_run ? "a real run would halt" : "halted"}: ${answer.halted}${answer.dry_run ? "" : `, ${String(answer.skipped)} left unread; run it again ${where}`} (see doctor approval-rejudge)\n`);
    else if (answer.next_after !== null) io.stderr(`more remain: run it again with --after ${String(answer.next_after)}\n`);
  });
  return answer.halted !== null && !answer.dry_run ? EXIT_REJUDGE_HALTED : EXIT.ok;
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

const DISCARD_OPTIONS = {
  ...JSON_FLAG,
  as: { type: "string" },
  source: { type: "string", multiple: true },
  "source-kind": { type: "string" },
  kind: { type: "string" },
  "extracted-before": { type: "string" },
  after: { type: "string" },
  policy: { type: "string" },
  "dry-run": { type: "boolean" },
} as const;

function parseDiscard(args: readonly string[]) {
  return parseArgs({ args: [...args], strict: true, allowPositionals: true, options: DISCARD_OPTIONS });
}

function scopeOf(value: string | undefined): string {
  const scope = ScopeName.safeParse(value);
  if (!scope.success) throw new CommandUsageError("a valid scope name is required");
  return scope.data;
}

function policyIdOf(value: string | undefined): string {
  if (value === undefined || !/^[1-9]\d{0,15}$/.test(value)) throw new CommandUsageError("<id> is the number of a discard policy (groundnote approval discard-policy list <scope>)");
  return value;
}

function asOf(values: { as?: string | undefined }): string {
  if (values.as === undefined || !DiscardRevokeRequest.shape.as.safeParse(values.as).success) throw new CommandUsageError("--as <email> names your own person grant with decide");
  return values.as;
}

function filterLine(policy: DiscardPolicyState): string {
  const f = policy.filter;
  const parts = [`first exception ${f.exception}`];
  if (f.source_ids !== null) parts.push(`sources ${f.source_ids.map(visible).join(", ")}`);
  if (f.source_kind !== null) parts.push(`source kind ${f.source_kind}`);
  if (f.proposal_kind !== null) parts.push(`kind ${f.proposal_kind}`);
  if (f.extracted_before !== null) parts.push(`proposed before ${f.extracted_before}`);
  return `policy ${String(policy.id)} (${policy.state}): ${f.action} where ${parts.join(", ")}`;
}

/** Stdin, stdout and stderr a terminal: the hurdle of `rule attest` against an agent in the operator's shell. */
function atTerminal(io: Parameters<OpsHandler>[1]): boolean {
  return io.stdin.isTTY && io.stdoutIsTTY === true && io.stderrIsTTY === true;
}

const discardDraft: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseDiscard(args);
  const scope = scopeOf(one(positionals, "<scope>"));
  const filter = DiscardFilter.safeParse({
    exception: "volume",
    source_ids: values.source ?? null,
    source_kind: values["source-kind"] ?? null,
    proposal_kind: values.kind ?? null,
    extracted_before: values["extracted-before"] ?? null,
  });
  if (!filter.success) throw new CommandUsageError("--source <id> (repeatable), --source-kind, --kind and --extracted-before <YYYY-MM-DD> narrow the policy; see groundnote help approval discard-policy");
  const policy = DiscardPolicyState.parse(await callOps(ops, "discardDraft", { params: { scope }, body: filter.data }));
  emit(io, values.json, policy, () => {
    io.stderr(`drafted ${filterLine(policy)}; it rejects nothing until the person attests it (groundnote approval discard-policy attest ${scope} ${String(policy.id)} --as <email>)\n`);
  });
  return EXIT.ok;
};

const discardList: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseDiscard(args);
  const scope = scopeOf(one(positionals, "<scope>"));
  const list = DiscardPolicyList.parse(await callOps(ops, "discardList", { params: { scope } }));
  emit(io, values.json, list, () => {
    if (list.policies.length === 0) io.stderr(`no discard policy in ${scope}\n`);
    for (const policy of list.policies) io.stdout(`${filterLine(policy)}; rejected ${String(policy.applied)}\n`);
  });
  return EXIT.ok;
};

/**
 * `attest` and `revoke` (D465): the operator, in person at their own terminal, through the ops route; `--as` names their
 * own person grant with `decide`. The attestation shows the policy and its dry run now and sends back the hashes and the
 * count shown, so a count or a set that moved since is refused (409). A hurdle like `rule attest`, also with `--json`.
 */
const discardPerson = (action: "attest" | "revoke"): OpsHandler => async (args, io, ops) => {
  const { values, positionals } = parseDiscard(args);
  const [scopeArg, idArg, ...rest] = positionals;
  if (rest.length > 0) throw new CommandUsageError(`groundnote approval discard-policy ${action} takes <scope> <id>`);
  const scope = scopeOf(scopeArg);
  const id = policyIdOf(idArg);
  const as = asOf(values);
  if (!atTerminal(io)) {
    io.stderr(`${action}-needs-terminal: approval discard-policy ${action} needs a person at a terminal on stdin, stdout and stderr; nothing was written\n`);
    return EXIT_NEEDS_TERMINAL;
  }
  let body: object = { as };
  let what = `revoke discard policy ${id}`;
  if (action === "attest") {
    const preview = DiscardPolicyPreview.parse(await callOps(ops, "discardPreview", { params: { scope, id } }));
    io.stderr(`${filterLine(preview.policy)}\n`);
    for (const [reason, count] of Object.entries(preview.skipped)) io.stderr(`left alone ${String(count)}: ${visible(reason)}\n`);
    io.stderr(`it would reject ${String(preview.dry_run_count)} open proposals now (set ${preview.match_sha256}), only these and never a later one, each under this policy in your name\n`);
    body = { as, policy_sha256: preview.policy.policy_sha256, dry_run_count: preview.dry_run_count, match_sha256: preview.match_sha256 };
    what = `attest discard policy ${id} (rejects ${String(preview.dry_run_count)})`;
  }
  const typed = await io.stdin.readLine(`type the scope ${scope} to ${what} as ${as}: `);
  if (typed.trim() !== scope) throw new CommandError(`not-${action === "attest" ? "attested" : "revoked"}`, "the typed scope does not match; nothing was written");
  const policy = DiscardPolicyState.parse(await callOps(ops, action === "attest" ? "discardAttest" : "discardRevoke", { params: { scope, id }, body }));
  emit(io, values.json, policy, () => {
    io.stderr(`${action === "attest" ? "attested" : "revoked"} ${filterLine(policy)}\n`);
  });
  return EXIT.ok;
};

const discardApply: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseDiscard(args);
  const scope = scopeOf(one(positionals, "<scope>"));
  if (values.after !== undefined && !/^\d{1,15}$/.test(values.after)) throw new CommandUsageError("--after takes the next_after of the previous run");
  if (values.policy !== undefined) policyIdOf(values.policy);
  // `next_after` is a place of one policy (#432 R7): `--after` goes with `--policy`.
  if (values.after !== undefined && values.policy === undefined) throw new CommandUsageError("--after needs --policy <id>: next_after is per policy");
  const body = {
    after: values.after === undefined ? 0 : Number(values.after),
    dry_run: values["dry-run"] === true,
    ...(values.policy === undefined ? {} : { policy: Number(values.policy) }),
  };
  const answer = DiscardApplyAnswer.parse(await callOps(ops, "discardApply", { params: { scope }, body }));
  emit(io, values.json, answer, () => {
    if (answer.policies.length === 0) io.stderr(`no attested discard policy in ${scope}; nothing was read\n`);
    const verb = answer.dry_run ? "would reject" : "rejected";
    for (const p of answer.policies) {
      const more = p.next_after === null ? "" : `, more remain: run it again with --policy ${String(p.policy)} --after ${String(p.next_after)}`;
      const stopped = p.stopped === null ? "" : `, stopped: ${p.stopped}`;
      io.stderr(`policy ${String(p.policy)}: ${String(p.examined)} read, ${String(p.rejected.length)} ${verb}${stopped}${more}\n`);
      for (const ref of p.rejected) io.stdout(`${verb} ${visible(ref)}\n`);
      for (const [reason, count] of Object.entries(p.skipped)) io.stdout(`left alone ${String(count)}: ${visible(reason)}\n`);
    }
  });
  return EXIT.ok;
};

/** `withdraw <scope> <id>` (#432 R3): a draft nobody attested goes away; ops access, as for the draft. */
const discardWithdraw: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseDiscard(args);
  const [scopeArg, idArg, ...rest] = positionals;
  if (rest.length > 0) throw new CommandUsageError("groundnote approval discard-policy withdraw takes <scope> <id>");
  const scope = scopeOf(scopeArg);
  const id = policyIdOf(idArg);
  const policy = DiscardPolicyState.parse(await callOps(ops, "discardWithdraw", { params: { scope, id } }));
  emit(io, values.json, policy, () => {
    io.stderr(`withdrew ${filterLine(policy)}\n`);
  });
  return EXIT.ok;
};

const DISCARD_ACTIONS: Readonly<Record<string, OpsHandler>> = {
  draft: discardDraft,
  withdraw: discardWithdraw,
  list: discardList,
  attest: discardPerson("attest"),
  revoke: discardPerson("revoke"),
  apply: discardApply,
};

/**
 * `groundnote approval discard-policy draft|withdraw|list|attest|revoke|apply …` (approval-modes.md §17, D465): the CLI reads two
 * words a command, so the action is the first argument.
 */
const discardPolicy: OpsHandler = (args, io, ops) => {
  const [action, ...rest] = args;
  const handler = action === undefined ? undefined : DISCARD_ACTIONS[action];
  if (handler === undefined) throw new CommandUsageError("groundnote approval discard-policy needs: draft, withdraw, list, attest, revoke or apply");
  return handler(rest, io, ops);
};

const STANDING_OPTIONS = { ...JSON_FLAG, as: { type: "string" }, hit: { type: "string", multiple: true } } as const;

function standingLine(policy: StandingDiscardState): string {
  const ended = policy.revoked_at === null ? "" : ` ${policy.revoked_at}`;
  const discarded = policy.hits.map((hit) => `${hit} ${String(policy.discarded[hit] ?? 0)}`).join(", ");
  return `standing policy ${String(policy.id)} (${policy.state}${ended}): ${policy.hits.join(" and ")}, attested by ${visible(policy.attested_by_identity)} at ${policy.attested_at}; rejected ${discarded}`;
}

/**
 * The paged dry run of the approval rerun (D480, S2/S3): per hit what an attestation would discard now
 * (`would_discard_unattested`), or what the active policy would (`would_discard`). Stores nothing.
 */
async function standingDryRun(ops: Parameters<OpsHandler>[2], scope: string): Promise<{ examined: number; hits: Partial<Record<StandingHit, number>> }> {
  const hits: Partial<Record<StandingHit, number>> = {};
  let examined = 0;
  for (let after: number | null = 0; after !== null; ) {
    const page = ApprovalRerunAnswer.parse(await callOps(ops, "approvalRerun", { params: { scope }, body: { after, dry_run: true } }));
    examined += page.examined;
    for (const counts of [page.would_discard_unattested, page.would_discard]) {
      for (const hit of STANDING_HITS) hits[hit] = (hits[hit] ?? 0) + (counts[hit] ?? 0);
    }
    after = page.next_after;
  }
  return { examined, hits };
}

/**
 * `attest <scope> --as <email> --hit duplicate|volume|volume-any …` and `revoke <scope> <id> --as <email>` (D480, S6): the person, in
 * person at their own terminal, through the ops route; `--as` names their own person grant with `decide`. The attestation
 * first runs the paged dry run and shows per hit what would go now. A hurdle like `rule attest`, also with `--json`.
 */
const standingPerson = (action: "attest" | "revoke"): OpsHandler => async (args, io, ops) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: STANDING_OPTIONS });
  const [scopeArg, idArg, ...rest] = positionals;
  if (action === "attest" ? idArg !== undefined : rest.length > 0) throw new CommandUsageError(`groundnote approval standing-discard ${action} takes ${action === "attest" ? "<scope>" : "<scope> <id>"}`);
  const scope = scopeOf(scopeArg);
  const id = action === "revoke" ? policyIdOf(idArg) : null;
  const as = asOf(values);
  const hits = values.hit ?? [];
  if (!hits.every((hit): hit is StandingHit => (STANDING_HITS as readonly string[]).includes(hit))) throw new CommandUsageError("--hit takes duplicate, volume or volume-any");
  if (!atTerminal(io)) {
    io.stderr(`${action}-needs-terminal: approval standing-discard ${action} needs a person at a terminal on stdin, stdout and stderr; nothing was written\n`);
    return EXIT_NEEDS_TERMINAL;
  }
  let what = `revoke standing discard policy ${String(id)}`;
  if (action === "attest") {
    const dry = await standingDryRun(ops, scope);
    io.stderr(`dry run over ${String(dry.examined)} open proposals, nothing stored\n`);
    for (const hit of hits) io.stderr(`it would reject ${String(dry.hits[hit] ?? 0)} now as ${hit}, and every later one that matches, each in your name\n`);
    what = `attest a standing discard policy for ${hits.join(" and ")}`;
  }
  const typed = await io.stdin.readLine(`type the scope ${scope} to ${what} as ${as}: `);
  if (typed.trim() !== scope) throw new CommandError(`not-${action === "attest" ? "attested" : "revoked"}`, "the typed scope does not match; nothing was written");
  const policy = StandingDiscardState.parse(
    action === "attest"
      ? await callOps(ops, "standingAttest", { params: { scope }, body: { as, scope: typed.trim(), hits } })
      : await callOps(ops, "standingRevoke", { params: { scope, id: String(id) }, body: { as } }),
  );
  emit(io, values.json, policy, () => {
    io.stderr(`${action === "attest" ? "attested" : "revoked"} ${standingLine(policy)}\n`);
  });
  return EXIT.ok;
};

const standingList: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG } });
  const scope = scopeOf(one(positionals, "<scope>"));
  const list = StandingDiscardList.parse(await callOps(ops, "standingList", { params: { scope } }));
  emit(io, values.json, list, () => {
    if (list.policies.length === 0) io.stderr(`no standing discard policy in ${scope}\n`);
    for (const policy of list.policies) io.stdout(`${standingLine(policy)}\n`);
  });
  return EXIT.ok;
};

/**
 * The sample from its pages (A-9955): one call per page of the dry run, each page's smallest keys kept with the earlier
 * ones, until the last page or `DISCARD_COUNT_MAX` open proposals were read (`capped`, A-9323). The seed the first page
 * names goes with every later one, so the draw is that of one seed over the whole stock read. Proposals filed or decided
 * between two calls are read as the page finds them, as with the paged rerun.
 */
async function samplePages(ops: Parameters<OpsHandler>[2], scope: string, hit: StandingHit, limit: number, seed: number | undefined): Promise<StandingSampleAnswer> {
  let drawn = seed;
  let examined = 0;
  let matched = 0;
  let sample: StandingSampleAnswer["sample"] = [];
  for (let after = 0; ; ) {
    const body = { hit, limit, after, ...(drawn === undefined ? {} : { seed: drawn }) };
    const page = StandingSamplePage.parse(await callOps(ops, "standingSample", { params: { scope }, body }));
    drawn = page.seed;
    examined += page.examined;
    matched += page.matched;
    sample = bottomK([...sample, ...page.sample], page.seed, limit);
    const capped = page.next_after !== null && examined >= DISCARD_COUNT_MAX;
    if (page.next_after === null || capped) return StandingSampleAnswer.parse({ scope, hit, seed: page.seed, examined, capped, matched, sample });
    after = page.next_after;
  }
}

/**
 * `sample <scope> --hit <hit> [--limit <n>] [--seed <n>] [--json]` (E-083): the proposals an attestation of the hit would
 * discard now, drawn evenly over the stock with the seed named, for an agent to check before the person attests. It
 * reads only, so it needs no terminal.
 */
const standingSample: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, hit: { type: "string" }, limit: { type: "string" }, seed: { type: "string" } } });
  const scope = scopeOf(one(positionals, "<scope>"));
  const hit = STANDING_HITS.find((h) => h === values.hit);
  if (hit === undefined) throw new CommandUsageError("--hit takes duplicate, volume or volume-any");
  if (values.limit !== undefined && !/^[1-9]\d{0,2}$/.test(values.limit)) throw new CommandUsageError(`--limit takes 1 to ${String(SAMPLE_MAX)}`);
  if (values.seed !== undefined && !/^\d{1,10}$/.test(values.seed)) throw new CommandUsageError("--seed takes the seed of an earlier sample");
  const answer = await samplePages(ops, scope, hit, values.limit === undefined ? SAMPLE_DEFAULT : Number(values.limit), values.seed === undefined ? undefined : Number(values.seed));
  emit(io, values.json, answer, () => {
    const read = answer.capped ? `the first ${String(answer.examined)} read, more unread` : `${String(answer.examined)} read`;
    io.stderr(`${String(answer.sample.length)} of ${String(answer.matched)} proposals ${answer.hit} would reject now, of ${read}; seed ${String(answer.seed)}\n`);
    for (const item of answer.sample) {
      const at = item.volume_at === null ? "" : `, volume at ${String(item.volume_at + 1)}`;
      io.stdout(`${visible(item.rule_id)} ${visible(item.source_id)} [${item.exceptions.map(visible).join(", ")}${at}]: ${visible(item.statement)}\n`);
    }
  });
  return EXIT.ok;
};

const STANDING_ACTIONS: Readonly<Record<string, OpsHandler>> = { list: standingList, attest: standingPerson("attest"), revoke: standingPerson("revoke"), sample: standingSample };

/** `groundnote approval standing-discard list|attest|revoke|sample …` (approval-modes.md §17.8, D480): the action is the first argument. */
const standingDiscard: OpsHandler = (args, io, ops) => {
  const [action, ...rest] = args;
  const handler = action === undefined ? undefined : STANDING_ACTIONS[action];
  if (handler === undefined) throw new CommandUsageError("groundnote approval standing-discard needs: list, attest, revoke or sample");
  return handler(rest, io, ops);
};

/**
 * `groundnote approval sample judge-status <scope> [--json]` (D490): what the external sample judge has left in the scope,
 * what it cannot be sent and how its newest run went; counts, times and classes only, never a statement or a window.
 */
const sampleJudgeStatus: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG } });
  const scope = scopeOf(one(positionals, "<scope>"));
  const status = SampleJudgeStatus.parse(await callOps(ops, "sampleJudgeStatus", { params: { scope } }));
  emit(io, values.json, status, () => {
    io.stdout(`judge ${status.enabled ? `on, model ${visible(status.model ?? "none")}` : "off"}\n`);
    io.stdout(`open ${String(status.open)}, of them ${String(status.stale)} drawn more than ${String(SAMPLE_JUDGE_STALE_DAYS)} days ago${status.oldest_open_drawn_at === null ? "" : `, oldest drawn ${status.oldest_open_drawn_at}`}\n`);
    for (const [skip, count] of Object.entries(status.skipped)) if (count > 0) io.stdout(`not sent ${String(count)}: ${skip}\n`);
    io.stdout(`judged today ${String(status.judged_today)} of ${String(status.daily_limit)} (UTC), used up ${String(status.exhausted)}\n`);
    if (status.last_run === null) io.stdout("no run delivered yet\n");
    else {
      const classes = Object.entries(status.last_run.verdicts).map(([verdict, count]) => `${verdict} ${String(count)}`).join(", ");
      io.stdout(`last run ${status.last_run.run} at ${status.last_run.last_at}: ${classes}\n`);
    }
    if (status.failed_in_a_row > 0) io.stdout(`deliveries without an answer in a row: ${String(status.failed_in_a_row)}\n`);
  });
  return EXIT.ok;
};

const SAMPLE_ACTIONS: Readonly<Record<string, OpsHandler>> = { "judge-status": sampleJudgeStatus };

/** `groundnote approval sample judge-status …`: the CLI reads two words a command, so the action is the first argument. */
const approvalSample: OpsHandler = (args, io, ops) => {
  const [action, ...rest] = args;
  const handler = action === undefined ? undefined : SAMPLE_ACTIONS[action];
  if (handler === undefined) throw new CommandUsageError("groundnote approval sample needs: judge-status");
  return handler(rest, io, ops);
};

export const APPROVAL_COMMANDS: Readonly<Record<string, OpsHandler>> = {
  "approval rerun": approvalRerun,
  "approval rejudge": approvalRejudge,
  "approval brake": brakeRelease,
  "approval discard-policy": discardPolicy,
  "approval standing-discard": standingDiscard,
  "approval sample": approvalSample,
};
