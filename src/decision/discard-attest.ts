import type { Db } from "../db/connection.js";
import { discardPolicy, type PolicyOutcome, type PolicyPerson, type PreviewOutcome } from "../trust/discard.js";
import type { DiscardFilter, DiscardPolicyState } from "../trust/discard-schemas.js";
import { countDiscard, policyHash, type DiscardReading } from "./policy/discard-match.js";

/*
 * The person's side of the discard policy (docs/approval-modes.md §17, D465, #412): the draft, the preview with its dry
 * run, the attestation and the revocation; the only writer of `discard_policy`, `discard_policy_attestation` and
 * `discard_policy_revocation`. `attestDiscardPolicy` and `revokeDiscardPolicy` are the one entry every person channel
 * calls: the ops route behind the CLI at a terminal, the approval page with CSRF and `decide`, a spoken yes of the voice
 * path later (E-029), each checking its own channel and the right `decide` before. Agents never attest or revoke.
 */

function isPerson(person: PolicyPerson): boolean {
  return person.grantId.startsWith("person:") && !person.agentEmails.has(person.identity.toLowerCase());
}

function stored(db: Db, id: number): DiscardPolicyState {
  const policy = discardPolicy(db, id);
  if (policy === undefined) throw new Error(`discard policy ${String(id)} is not stored`);
  return policy;
}

/** A draft: anyone with ops access writes one; it rejects nothing until a person attests it. */
export function draftDiscardPolicy(db: Db, scope: string, filter: DiscardFilter, now: Date): DiscardPolicyState {
  const result = db
    .prepare(
      `INSERT INTO discard_policy (drafted_at, exception, source_ids, source_kind, proposal_kind, extracted_before, action, policy_sha256)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      now.toISOString(),
      filter.exception,
      filter.source_ids === null ? null : JSON.stringify(filter.source_ids),
      filter.source_kind,
      filter.proposal_kind,
      filter.extracted_before,
      filter.action,
      policyHash(scope, filter),
    );
  return stored(db, Number(result.lastInsertRowid));
}

/** The highest `rule.seq` and the attestation time of an active or revoked policy, for its remaining matches. */
function cutoffOf(db: Db, id: number): { seq: number; attestedAt: string } | null {
  const row = db.prepare("SELECT cutoff_seq AS seq, attested_at AS attestedAt FROM discard_policy_attestation WHERE policy_id = ?").get(id) as { seq: number; attestedAt: string } | undefined;
  return row ?? null;
}

/**
 * What a person attests: the policy and its dry run now, under the current ruleset. For an attested policy the count is
 * what it would still reject. Reads only, the process log silent (§17: the dry run writes and logs nothing).
 */
export function previewDiscardPolicy(db: Db, scope: string, id: number, context: DiscardReading): PreviewOutcome {
  const policy = discardPolicy(db, id);
  if (policy === undefined) return { ok: false, error: { status: 404, code: "not-found" } };
  const counted = countDiscard(db, scope, policy.filter, context, cutoffOf(db, id));
  if (!counted.ok) return { ok: false, error: { status: 422, code: counted.code } };
  return { ok: true, preview: { scope, policy, dry_run_count: counted.count, skipped: counted.skipped } };
}

/**
 * The person's attestation (§17): of exactly the hash they saw and with the dry-run count they saw. The count is computed
 * again here, in the transaction of the write; another count is 409 `dry-run-mismatch`, so no attestation stands for a
 * set the person did not see. The highest `rule.seq` now bounds the policy (expiry 0 days).
 */
export function attestDiscardPolicy(db: Db, scope: string, person: PolicyPerson, request: { id: number; policySha256: string; dryRunCount: number }, context: DiscardReading): PolicyOutcome {
  if (!isPerson(person)) return { ok: false, error: { status: 403, code: "not-a-person" } };
  return db.transaction((): PolicyOutcome => {
    const policy = discardPolicy(db, request.id);
    if (policy === undefined) return { ok: false, error: { status: 404, code: "not-found" } };
    if (policy.state !== "draft") return { ok: false, error: { status: 409, code: "already-attested" } };
    if (policy.policy_sha256 !== request.policySha256 || policyHash(scope, policy.filter) !== policy.policy_sha256) return { ok: false, error: { status: 409, code: "policy-changed" } };
    const counted = countDiscard(db, scope, policy.filter, context, null);
    if (!counted.ok) return { ok: false, error: { status: 422, code: counted.code } };
    if (counted.count !== request.dryRunCount) return { ok: false, error: { status: 409, code: "dry-run-mismatch", dry_run_count: counted.count } };
    const cutoff = db.prepare("SELECT coalesce(max(seq), 0) FROM rule").pluck().get() as number;
    db.prepare(
      `INSERT INTO discard_policy_attestation (policy_id, attested_at, attested_by, attested_by_identity, via, policy_sha256, dry_run_count, cutoff_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(request.id, context.now.toISOString(), person.grantId, person.identity, person.via, policy.policy_sha256, counted.count, cutoff);
    return { ok: true, policy: stored(db, request.id) };
  })();
}

/** The person's revocation (§17): the policy rejects nothing more; what it rejected stays, each re-openable as today. */
export function revokeDiscardPolicy(db: Db, person: PolicyPerson, id: number, now: Date): PolicyOutcome {
  if (!isPerson(person)) return { ok: false, error: { status: 403, code: "not-a-person" } };
  return db.transaction((): PolicyOutcome => {
    const policy = discardPolicy(db, id);
    if (policy === undefined) return { ok: false, error: { status: 404, code: "not-found" } };
    if (policy.state === "draft") return { ok: false, error: { status: 409, code: "not-attested" } };
    if (policy.state === "revoked") return { ok: false, error: { status: 409, code: "already-revoked" } };
    db.prepare("INSERT INTO discard_policy_revocation (policy_id, revoked_at, revoked_by, revoked_by_identity, via) VALUES (?, ?, ?, ?, ?)").run(
      id,
      now.toISOString(),
      person.grantId,
      person.identity,
      person.via,
    );
    return { ok: true, policy: stored(db, id) };
  })();
}
