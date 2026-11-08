import { effectivePolicy, internalParticipantsOf, type ApprovalConfig } from "../../config/approval.js";
import type { Finding, OpsStatus } from "../schemas.js";
import { ok, skip, warn } from "./checks.js";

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
