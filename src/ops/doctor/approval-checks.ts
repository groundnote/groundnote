import { effectivePolicy, internalParticipantsOf, type ApprovalConfig } from "../../config/approval.js";
import type { Finding, OpsStatus } from "../schemas.js";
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

/**
 * `approval-discard` (D465): per attested discard policy of an open scope, how many proposals it rejected; warns while
 * an active policy halts because its attesting grant no longer decides (#432 R8), never fails.
 */
export function checkDiscardPolicies(status: OpsStatus | undefined): Finding {
  if (status === undefined) return skip("approval-discard", "the service did not answer (see ops-listener)");
  const policies = status.scopes.flatMap((s) => (s.discard_policies ?? []).filter((p) => p.state === "active" || p.state === "revoked").map((p) => ({ scope: s.scope, ...p })));
  if (policies.length === 0) return skip("approval-discard", "no attested discard policy");
  const message = policies.map((p) => `${p.scope} policy ${String(p.id)} (${p.state}${p.attester_active === false ? ", halted" : ""}) rejected ${String(p.applied)}`).join(", ");
  if (!policies.some((p) => p.attester_active === false)) return ok("approval-discard", message);
  return warn("approval-discard", message, "the person who attested a halted policy no longer holds an active person grant with decide in its scope: re-enable the grant, or revoke the policy and let a person attest a new one");
}
