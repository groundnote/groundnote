import { effectivePolicy, internalParticipantsOf, type ApprovalConfig } from "../../config/approval.js";
import type { Finding } from "../schemas.js";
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
