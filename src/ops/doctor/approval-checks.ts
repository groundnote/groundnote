import { effectivePolicy, internalParticipantsOf, type ApprovalConfig } from "../../config/approval.js";
import { REJUDGE_DAILY_LIMIT, type RejudgeHalt } from "../../domain/quote-rejudge.js";
import { SAMPLE_JUDGE_STALE_DAYS } from "../../contracts/sample-judge.js";
import { DISCARD_DAILY_LIMIT } from "../../trust/standing-discard.js";
import type { Finding, OpsStatus, StandingDiscards } from "../schemas.js";
import { fail, ok, skip, warn } from "./checks.js";

/**
 * `operator-mailboxes` (architecture.md §17.9 S2, option B of 2026-11-19): the operator's declaration that only a person
 * sends from each listed mailbox, shown on every run, since the server cannot check it and the ground `operator-self`
 * rests on it.
 */
export function checkOperatorMailboxes(config: { approval?: ApprovalConfig | undefined } | undefined): Finding {
  if (config === undefined) return skip("operator-mailboxes", "groundnote.json unreadable (see config-file)");
  const mailboxes = config.approval?.operator_mailboxes ?? [];
  if (mailboxes.length === 0) return skip("operator-mailboxes", "no operator mailbox listed");
  const scopes = Object.entries(config.approval?.scopes ?? {}).filter(([, policy]) => policy.trust.includes("operator-self")).map(([scope]) => scope);
  const grounds = scopes.length === 0 ? "no scope uses operator-self" : `operator-self in ${scopes.join(", ")}`;
  return ok(
    "operator-mailboxes",
    `declared person-only: ${mailboxes.map((mailbox) => mailbox.address).join(", ")} (${grounds}); an agent, app, delegate or rule that sends from one breaks the declaration`,
  );
}

/** The sensitive classes an internal speaker lets the policy adopt; `access` is a mandatory exception and never is. */
const LENT_CLASSES = ["personal-data", "legal", "pricing"] as const;

/**
 * `approval-participants` (threat model FE6): a scope that lists `internal_participants` and lets a class of
 * `LENT_CLASSES` resolve to `auto`. Nothing authenticates who spoke in a meeting, so a prepared invitation and a
 * guest under the name of an absent colleague are enough for an adopted rule of such a class.
 */
export function checkInternalParticipants(config: { approval?: ApprovalConfig | undefined } | undefined): Finding {
  if (config === undefined) return skip("approval-participants", "groundnote.json unreadable (see config-file)");
  const listed = Object.keys(config.approval?.scopes ?? {}).filter((scope) => internalParticipantsOf(config.approval, scope).length > 0);
  if (listed.length === 0) return skip("approval-participants", "no scope lists internal_participants");
  const atRisk = listed.flatMap((scope) => {
    const { classes } = effectivePolicy(config, scope);
    const auto = LENT_CLASSES.filter((c) => classes[c] === "auto");
    return auto.length === 0 ? [] : [`${scope} (${auto.join(", ")})`];
  });
  if (atRisk.length === 0) return ok("approval-participants", `internal_participants in ${listed.join(", ")}, no sensitive class on auto`);
  return warn(
    "approval-participants",
    `internal_participants with sensitive classes on auto: ${atRisk.join("; ")}. A prepared invitation and a guest under the name of an absent colleague are enough for an adopted rule of these classes`,
    "set these classes to review in approval.scopes.<scope>.classes, or remove internal_participants (docs/security/threat-model.md FE6)",
  );
}

/**
 * `approval-expiry` (D393): how many proposals the next tick of the expiry lets expire, per scope. After an update
 * to a version with `approval.proposal_ttl_days` an instance with an `approval` block lets its backlog expire at the
 * first tick; this line says how many before it does. Nothing is taken over (invariant 12).
 */
export function checkProposalExpiry(status: OpsStatus | undefined): Finding {
  if (status === undefined) return skip("approval-expiry", "the service did not answer (see ops-listener)");
  const counted = status.scopes.filter((s) => typeof s.proposals_expiring === "number");
  if (counted.length === 0) return skip("approval-expiry", "no expiry: no approval block, proposal_ttl_days null or no open scope");
  const total = counted.reduce((n, s) => n + (s.proposals_expiring ?? 0), 0);
  const parts = counted.map((s) => `${s.scope} ${String(s.proposals_expiring)}`).join(", ");
  const message = `${String(total)} proposals expire at the next tick (${parts}); /approval/expired brings one back`;
  return total === 0 ? ok("approval-expiry", message) : warn("approval-expiry", message, "set approval.proposal_ttl_days: null to keep them in the queues, or decide them first");
}

/** `approval-sample` (D458): drawn items a person has left open longer than 14 days; silence never brakes. */
export function checkAutoSample(status: OpsStatus | undefined): Finding {
  if (status === undefined) return skip("approval-sample", "the service did not answer (see ops-listener)");
  const read = status.scopes.filter((s) => s.auto_sample !== undefined);
  if (read.length === 0) return skip("approval-sample", "no open scope reports a sample");
  const overdue = read.filter((s) => (s.auto_sample?.open_overdue ?? 0) > 0);
  if (overdue.length === 0) return ok("approval-sample", "no sample item open longer than 14 days");
  const parts = overdue.map((s) => `${s.scope} ${String(s.auto_sample?.open_overdue ?? 0)}`).join(", ");
  return warn("approval-sample", `sample items open longer than 14 days: ${parts}`, "judge them on /approval/asks?scope=<scope>: Right or Wrong");
}

/** `approval-brake` (D458): red while a scope's sample brake holds every adoption by mode or class. */
export function checkSampleBrake(status: OpsStatus | undefined): Finding {
  if (status === undefined) return skip("approval-brake", "the service did not answer (see ops-listener)");
  const read = status.scopes.filter((s) => s.auto_sample !== undefined);
  if (read.length === 0) return skip("approval-brake", "no open scope reports a sample");
  const engaged = read.filter((s) => s.auto_sample?.brake.engaged === true);
  if (engaged.length === 0) return ok("approval-brake", "no sample brake engaged");
  const parts = engaged.map((s) => `${s.scope} (${String(s.auto_sample?.brake.wrong ?? 0)} of ${String(s.auto_sample?.brake.judged ?? 0)} wrong)`).join(", ");
  return fail(
    "approval-brake",
    `the sample brake holds every adoption by mode or class in ${parts}`,
    "look at the wrong items on /approval/asks and fix the approval settings; only the operator, in person at their own terminal, releases it (groundnote approval brake release <scope> --as <email> --reason <text>)",
  );
}

/** What to do after each halt of the approval rejudge (D470). */
const REJUDGE_FIX: Readonly<Record<RejudgeHalt, string>> = {
  "daily-limit": `the scope used its ${String(REJUDGE_DAILY_LIMIT)} judge calls of the day (UTC): run groundnote approval rejudge again tomorrow with the --after it named`,
  "budget-half": "the grant service:quote-support spent half its monthly cap, the rest is kept for new proposals: run it again next month, or raise search.reranker.monthly_cap_usd_per_grant",
  budget: "stage c refused the call for a monthly cap (see stage-c-budget): run it again once the cap allows",
  "judge-pending": "proposals were waiting for the live judge, which goes first: run it again after the next memory pass",
  "support-off": "quote support is off for the scope (memory.scopes.<scope>.jev_uses): switch it on, or leave the held proposals to a person",
};

/**
 * `approval-rejudge` (D470): the newest run of the approval rejudge per open scope; warns while the newest run of a scope
 * halted, with what to do, so a halt is never silent. Never fails: a halted rejudge holds proposals for a person, as before.
 */
export function checkRejudge(status: OpsStatus | undefined): Finding {
  if (status === undefined) return skip("approval-rejudge", "the service did not answer (see ops-listener)");
  const runs = status.scopes.flatMap((s) => (s.rejudge === undefined || s.rejudge === null ? [] : [{ scope: s.scope, ...s.rejudge }]));
  if (runs.length === 0) return skip("approval-rejudge", "no approval rejudge has run");
  const message = runs.map((r) => `${r.scope}: ${String(r.supported)} of ${String(r.judged)} judged supported at ${r.finished_at}${r.halted === null ? "" : `, halted (${r.halted})`}`).join("; ");
  const halted = runs.filter((r) => r.halted !== null);
  if (halted.length === 0) return ok("approval-rejudge", message);
  return warn("approval-rejudge", message, halted.map((r) => `${r.scope}: ${r.halted === null ? "" : REJUDGE_FIX[r.halted]}`).join("; "));
}

const ATTESTER_GONE =
  "the person who attested a halted policy no longer holds an active person grant with decide in its scope: re-enable the grant, or revoke the policy and let a person attest a new one";

type StandingPolicy = StandingDiscards["policies"][number];

const STANDING_FIX: Readonly<Record<NonNullable<StandingPolicy["halted"]>, string>> = {
  "attester-inactive": ATTESTER_GONE,
  "daily-limit": `the discard policies of a scope reject at most ${String(DISCARD_DAILY_LIMIT)} proposals a zone day; the standing policy goes on tomorrow by itself`,
};

const total = (discarded: StandingPolicy["discarded"]): number => Object.values(discarded).reduce((sum, n) => sum + n, 0);

/** One standing policy for the message: state, its rejections per hit, and per day of the last seven, today last. */
function standingLine(scope: string, p: StandingPolicy): string {
  const hits = p.hits.map((hit) => `${hit} ${String(p.discarded[hit] ?? 0)}`).join(", ");
  const days = p.by_day.map((d) => String(total(d.discarded))).join("/");
  return `${scope} standing policy ${String(p.id)} (${p.state}${p.halted === null ? "" : `, halted: ${p.halted}`}) rejected ${hits}; per day since ${p.by_day[0]?.day ?? "?"}: ${days}`;
}

/**
 * `approval-discard` (D465, D480): per attested discard policy of an open scope, how many proposals it rejected, for a
 * standing one also per day of the last seven; warns while an active policy halts (its attesting grant no longer decides,
 * #432 R8, or the shared daily limit is reached) and while proposals stand rejected behind an original that fell, never
 * fails. `held_by_bound` (P-10702) is a measure in the message, no warning: those proposals stay held for a person.
 */
export function checkDiscardPolicies(status: OpsStatus | undefined): Finding {
  if (status === undefined) return skip("approval-discard", "the service did not answer (see ops-listener)");
  const policies = status.scopes.flatMap((s) => (s.discard_policies ?? []).filter((p) => p.state === "active" || p.state === "revoked").map((p) => ({ scope: s.scope, ...p })));
  const standing = status.scopes.flatMap((s) => (s.standing_discards === undefined || s.standing_discards.policies.length === 0 ? [] : [{ scope: s.scope, ...s.standing_discards }]));
  if (policies.length === 0 && standing.length === 0) return skip("approval-discard", "no attested discard policy");
  const fallen = standing.filter((s) => s.behind_fallen > 0).map((s) => `${s.scope}: ${String(s.behind_fallen)} rejected behind an original that no longer stands`);
  const message = [
    ...policies.map((p) => `${p.scope} policy ${String(p.id)} (${p.state}${p.attester_active === false ? ", halted" : ""}) rejected ${String(p.applied)}`),
    ...standing.flatMap((s) => s.policies.map((p) => standingLine(s.scope, p))),
    ...standing.filter((s) => s.held_by_bound > 0).map((s) => `${s.scope}: ${String(s.held_by_bound)} held, their pair key shared beyond the bound`),
    ...fallen,
  ].join(", ");
  const halts = new Set<NonNullable<StandingPolicy["halted"]>>(standing.flatMap((s) => s.policies.flatMap((p) => (p.halted === null ? [] : [p.halted]))));
  if (policies.some((p) => p.attester_active === false)) halts.add("attester-inactive");
  const remedies = [...[...halts].map((h) => STANDING_FIX[h]), ...(fallen.length === 0 ? [] : ["read /approval/discard-policies of the scope: it lists what was rejected behind each fallen original; propose again what still holds"])];
  return remedies.length === 0 ? ok("approval-discard", message) : warn("approval-discard", message, remedies.join("; "));
}

/**
 * `approval-sample-judge` (D490): per scope whose external judge is switched on, items of a sample drawn more than eight
 * days ago still open (no runner came), items that used up their attempts, and the newest three deliveries without an
 * answer. Warns, never fails: the judge only measures, and `brakeOf` reads none of it.
 */
export function checkSampleJudge(status: OpsStatus | undefined): Finding {
  if (status === undefined) return skip("approval-sample-judge", "the service did not answer (see ops-listener)");
  const judged = status.scopes.flatMap((s) => (s.sample_judge === undefined ? [] : [s.sample_judge]));
  if (judged.length === 0) return skip("approval-sample-judge", "no scope switches the sample judge on");
  const problems = judged.flatMap((j) => [
    ...(j.stale > 0 ? [`${j.scope}: ${String(j.stale)} open longer than ${String(SAMPLE_JUDGE_STALE_DAYS)} days`] : []),
    ...(j.exhausted > 0 ? [`${j.scope}: ${String(j.exhausted)} used up their attempts`] : []),
    ...(j.failed_in_a_row >= 3 ? [`${j.scope}: the last three deliveries got no answer`] : []),
  ]);
  const runs = judged.map((j) => `${j.scope} ${String(j.open)} open, last run ${j.last_run === null ? "none" : j.last_run.last_at}`).join("; ");
  if (problems.length === 0) return ok("approval-sample-judge", runs);
  return warn("approval-sample-judge", problems.join("; "), "check the runner's schedule and log, then groundnote approval sample judge-status <scope>");
}
