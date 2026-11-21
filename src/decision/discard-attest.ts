import type { Db } from "../db/connection.js";
import { discardPolicy, type DraftOutcome, type PolicyOutcome, type PolicyPerson, type PreviewOutcome } from "../trust/discard.js";
import type { DiscardFilter, DiscardPolicyState } from "../trust/discard-schemas.js";
import { matchDiscard, policyHash, remainingDiscard, type DiscardReading } from "./policy/discard-match.js";

/*
 * The person's side of the discard policy (docs/approval-modes.md §17, D465, #412): the draft and its withdrawal, the
 * preview with its dry run, the attestation with its matched set and the revocation; the only writer of
 * `discard_policy`, `discard_policy_withdrawal`, `discard_policy_attestation`, `discard_policy_member` and
 * `discard_policy_revocation`. `attestDiscardPolicy` and `revokeDiscardPolicy` are the one entry every person channel
 * calls: the ops route behind the CLI at a terminal, the approval page with CSRF and `decide`, a spoken yes of the voice
 * path later (E-029), each checking its own channel and the right `decide` before. Agents never attest or revoke.
 */

/** Drafts neither attested nor withdrawn per scope file at most (#432 R3): an unbounded pile would cost every reader. */
export const DISCARD_OPEN_DRAFTS = 20;

function isPerson(person: PolicyPerson): boolean {
  return person.grantId.startsWith("person:") && !person.agentEmails.has(person.identity.toLowerCase());
}

function stored(db: Db, id: number): DiscardPolicyState {
  const policy = discardPolicy(db, id);
  if (policy === undefined) throw new Error(`discard policy ${String(id)} is not stored`);
  return policy;
}

/** A draft: anyone with ops access writes one; it rejects nothing until a person attests it. */
export function draftDiscardPolicy(db: Db, scope: string, filter: DiscardFilter, now: Date): DraftOutcome {
  return db.transaction((): DraftOutcome => {
    const open = db
      .prepare(
        `SELECT count(*) FROM discard_policy p WHERE NOT EXISTS (SELECT 1 FROM discard_policy_attestation a WHERE a.policy_id = p.id)
           AND NOT EXISTS (SELECT 1 FROM discard_policy_withdrawal w WHERE w.policy_id = p.id)`,
      )
      .pluck()
      .get() as number;
    if (open >= DISCARD_OPEN_DRAFTS) return { ok: false, error: { status: 409, code: "too-many-drafts" } };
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
    return { ok: true, policy: stored(db, Number(result.lastInsertRowid)) };
  })();
}

/** A draft withdrawn before anyone attested it (#432 R3): by the ops socket (`ops`) or a person on the approval page. */
export function withdrawDiscardPolicy(db: Db, id: number, by: string, now: Date): PolicyOutcome {
  return db.transaction((): PolicyOutcome => {
    const policy = discardPolicy(db, id);
    if (policy === undefined) return { ok: false, error: { status: 404, code: "not-found" } };
    if (policy.state === "withdrawn") return { ok: false, error: { status: 409, code: "withdrawn" } };
    if (policy.state !== "draft") return { ok: false, error: { status: 409, code: "already-attested" } };
    db.prepare("INSERT INTO discard_policy_withdrawal (policy_id, withdrawn_at, withdrawn_by) VALUES (?, ?, ?)").run(id, now.toISOString(), by);
    return { ok: true, policy: stored(db, id) };
  })();
}

/** The attestation time of an attested policy. */
function attestedAt(db: Db, id: number): string | undefined {
  return db.prepare("SELECT attested_at FROM discard_policy_attestation WHERE policy_id = ?").pluck().get(id) as string | undefined;
}

/**
 * What a person attests: the policy, its dry-run count and the hash of the matched set, now and under the current
 * ruleset. For an attested policy: what it would still reject of its set (`match_sha256` the stored one). Reads only, the
 * process log silent (§17: the dry run writes and logs nothing).
 */
export function previewDiscardPolicy(db: Db, scope: string, id: number, context: DiscardReading): PreviewOutcome {
  const policy = discardPolicy(db, id);
  if (policy === undefined) return { ok: false, error: { status: 404, code: "not-found" } };
  if (policy.state === "withdrawn") return { ok: false, error: { status: 409, code: "withdrawn" } };
  const at = attestedAt(db, id);
  if (at !== undefined && policy.match_sha256 !== null) {
    const remaining = remainingDiscard(db, scope, id, at, context);
    return { ok: true, preview: { scope, policy, dry_run_count: remaining.count, match_sha256: policy.match_sha256, skipped: remaining.skipped } };
  }
  const matched = matchDiscard(db, scope, policy.filter, context);
  if (!matched.ok) return { ok: false, error: { status: 422, code: matched.code } };
  return { ok: true, preview: { scope, policy, dry_run_count: matched.members.length, match_sha256: matched.matchSha256, skipped: matched.skipped } };
}

/**
 * The person's attestation (§17): of exactly the hash of the policy they saw, with the dry-run count and the hash of the
 * matched set they saw. Both are computed again here, in the transaction of the write; another count is 409
 * `dry-run-mismatch`, another set of the same count 409 `match-changed`, so no attestation stands for a set the person
 * did not see. The set is stored with it (`discard_policy_member`): the policy never rejects anything else (#432 S1).
 */
export function attestDiscardPolicy(
  db: Db,
  scope: string,
  person: PolicyPerson,
  request: { id: number; policySha256: string; dryRunCount: number; matchSha256: string },
  context: DiscardReading,
): PolicyOutcome {
  if (!isPerson(person)) return { ok: false, error: { status: 403, code: "not-a-person" } };
  return db.transaction((): PolicyOutcome => {
    const policy = discardPolicy(db, request.id);
    if (policy === undefined) return { ok: false, error: { status: 404, code: "not-found" } };
    if (policy.state === "withdrawn") return { ok: false, error: { status: 409, code: "withdrawn" } };
    if (policy.state !== "draft") return { ok: false, error: { status: 409, code: "already-attested" } };
    if (policy.policy_sha256 !== request.policySha256 || policyHash(scope, policy.filter) !== policy.policy_sha256) return { ok: false, error: { status: 409, code: "policy-changed" } };
    const matched = matchDiscard(db, scope, policy.filter, context);
    if (!matched.ok) return { ok: false, error: { status: 422, code: matched.code } };
    if (matched.members.length !== request.dryRunCount) return { ok: false, error: { status: 409, code: "dry-run-mismatch", dry_run_count: matched.members.length } };
    if (matched.matchSha256 !== request.matchSha256) return { ok: false, error: { status: 409, code: "match-changed" } };
    const cutoff = db.prepare("SELECT coalesce(max(seq), 0) FROM rule").pluck().get() as number;
    db.prepare(
      `INSERT INTO discard_policy_attestation (policy_id, attested_at, attested_by, attested_by_identity, via, policy_sha256, dry_run_count, match_sha256, cutoff_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(request.id, context.now.toISOString(), person.grantId, person.identity, person.via, policy.policy_sha256, matched.members.length, matched.matchSha256, cutoff);
    const member = db.prepare("INSERT INTO discard_policy_member (policy_id, rule_id, version) VALUES (?, ?, ?)");
    for (const m of matched.members) member.run(request.id, m.rule_id, m.version);
    return { ok: true, policy: stored(db, request.id) };
  })();
}

/** The person's revocation (§17): the policy rejects nothing more; what it rejected stays, each re-openable as today. */
export function revokeDiscardPolicy(db: Db, person: PolicyPerson, id: number, now: Date): PolicyOutcome {
  if (!isPerson(person)) return { ok: false, error: { status: 403, code: "not-a-person" } };
  return db.transaction((): PolicyOutcome => {
    const policy = discardPolicy(db, id);
    if (policy === undefined) return { ok: false, error: { status: 404, code: "not-found" } };
    if (policy.state === "draft" || policy.state === "withdrawn") return { ok: false, error: { status: 409, code: "not-attested" } };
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
