import type { Db } from "../db/connection.js";
import { DiscardFilter, type DiscardPolicyPreview, type DiscardPolicyState } from "./discard-schemas.js";

/** Who attests or revokes a policy: a person grant by its id and verified e-mail, and the channel it came through. */
export interface PolicyPerson {
  grantId: string;
  identity: string;
  /** `access.agent_emails`: such an e-mail never attests or revokes, whatever its grant (D431). */
  agentEmails: ReadonlySet<string>;
  via: "cli" | "approval" | "voice";
}

/** The refusals of `src/decision/discard-attest.ts`, read by the ops route and the approval page. */
export type PolicyRefusal =
  | { status: 403; code: "not-a-person" }
  | { status: 404; code: "not-found" }
  | { status: 409; code: "already-attested" | "policy-changed" | "not-attested" | "already-revoked" }
  | { status: 409; code: "dry-run-mismatch"; dry_run_count: number }
  | { status: 422; code: "too-many-candidates" };

export type PolicyOutcome = { ok: true; policy: DiscardPolicyState } | { ok: false; error: PolicyRefusal };
export type PreviewOutcome = { ok: true; preview: DiscardPolicyPreview } | { ok: false; error: Extract<PolicyRefusal, { status: 404 | 422 }> };

/*
 * Reading the discard policies of one scope file (docs/approval-modes.md §17, D465): for the weekly list, `doctor` and the
 * ops routes. Read only; the writers are `src/decision/discard-attest.ts` and `src/decision/discard-apply.ts`.
 */

interface PolicyRow {
  id: number;
  drafted_at: string;
  exception: string;
  source_ids: string | null;
  source_kind: string | null;
  proposal_kind: string | null;
  extracted_before: string | null;
  action: string;
  policy_sha256: string;
  attested_by: string | null;
  attested_at: string | null;
  dry_run_count: number | null;
  revoked_at: string | null;
  applied: number;
}

const SELECT = `SELECT p.*, a.attested_by, a.attested_at, a.dry_run_count, v.revoked_at,
    (SELECT count(*) FROM discard_policy_rejection j JOIN discard_policy_run r ON r.id = j.run_id WHERE r.policy_id = p.id) AS applied
  FROM discard_policy p
  LEFT JOIN discard_policy_attestation a ON a.policy_id = p.id
  LEFT JOIN discard_policy_revocation v ON v.policy_id = p.id`;

function stateOf(row: PolicyRow): DiscardPolicyState {
  const filter = DiscardFilter.parse({
    exception: row.exception,
    source_ids: row.source_ids === null ? null : (JSON.parse(row.source_ids) as unknown),
    source_kind: row.source_kind,
    proposal_kind: row.proposal_kind,
    extracted_before: row.extracted_before,
    action: row.action,
  });
  return {
    id: row.id,
    state: row.revoked_at !== null ? "revoked" : row.attested_at !== null ? "active" : "draft",
    filter,
    policy_sha256: row.policy_sha256,
    drafted_at: row.drafted_at,
    attested_by: row.attested_by,
    attested_at: row.attested_at,
    dry_run_count: row.dry_run_count,
    revoked_at: row.revoked_at,
    applied: row.applied,
  };
}

/** Every policy of the scope file, oldest first. */
export function discardPolicies(db: Db): DiscardPolicyState[] {
  return (db.prepare(`${SELECT} ORDER BY p.id`).all() as PolicyRow[]).map(stateOf);
}

/** Per policy of the scope file, what the weekly list and `doctor` show: its state and its rejections, in all and since `since`. */
export function discardApplied(db: Db, since: Date): { id: number; state: DiscardPolicyState["state"]; applied: number; applied_since: number }[] {
  const recent = db
    .prepare("SELECT count(*) FROM discard_policy_rejection j JOIN discard_policy_run r ON r.id = j.run_id JOIN decision d ON d.id = j.decision_id WHERE r.policy_id = ? AND d.decided_at >= ?")
    .pluck();
  return discardPolicies(db).map((policy) => ({ id: policy.id, state: policy.state, applied: policy.applied, applied_since: recent.get(policy.id, since.toISOString()) as number }));
}

/** One policy, or undefined for an id this scope file never gave out. */
export function discardPolicy(db: Db, id: number): DiscardPolicyState | undefined {
  const row = db.prepare(`${SELECT} WHERE p.id = ?`).get(id) as PolicyRow | undefined;
  return row === undefined ? undefined : stateOf(row);
}
