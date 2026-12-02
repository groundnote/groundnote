import type { Db } from "../db/connection.js";
import { dayBoundsInZone, todayIn } from "../domain/time.js";
import type { LexicalOptions } from "../search/lexical/options.js";
import { discardPolicies } from "../trust/discard.js";
import type { DiscardApplied, DiscardApplyAnswer, DiscardPolicyState } from "../trust/discard-schemas.js";
import { decide, DISCARD_REASON, type DecideContext } from "./decide.js";
import { DISCARD_PAGE, discardSkip, memberCandidates, SILENT, type DiscardReading } from "./policy/discard-match.js";

/*
 * The instance applies an attested discard policy (docs/approval-modes.md §17, D465, #412): on the hourly tick or through
 * `POST /ops/approval/:scope/discard-policies/apply`. It reads only the set the person attested (`discard_policy_member`,
 * #432 S1), narrowed by the classification now and the skips. Each rejection is a normal `reject` through `decide()`, as
 * the person who attested the policy, with the reserved reason `discard-policy:<id>` (only this file sets it), and one
 * `discard_policy_rejection` row of the page's `discard_policy_run`; the only writer of both tables. It only rejects,
 * never adopts (invariant 12). Imported by `src/main.ts` alone (test/arch "AT2c, D465").
 */

/** Rejections by every discard policy of one scope file per zone day. */
export const DISCARD_DAILY_LIMIT = 1000;

export interface DiscardApplyContext extends DiscardReading {
  lexical: LexicalOptions;
  structure: DecideContext["structure"];
  /** Whether the attesting person's grant is still an active person grant with `decide` in the scope, no agent's (D431). */
  attesterActive: (grant: { id: string; identity: string }, scope: string) => boolean;
  /** {@link DISCARD_DAILY_LIMIT} unless a test sets it. */
  dailyLimit?: number;
  /** {@link DISCARD_PAGE} unless a test sets it. */
  page?: number;
}

export interface DiscardApplyRequest {
  after: number;
  dryRun: boolean;
  startedBy: "ops" | "tick";
  /** The tick's place per policy id, where it differs from `after`. */
  cursors?: ReadonlyMap<number, number>;
  /** Only this policy (#432 R7): `after` is a place of one policy. */
  policy?: number;
}

interface Attestation {
  attested_by: string;
  attested_by_identity: string;
  attested_at: string;
}

/** Carries the answer of a dry run out of the transaction it rolls back. */
class DryRunDone extends Error {
  constructor(readonly answer: DiscardApplied) {
    super("dry run");
  }
}

/** One page per active policy of the scope; a dry run reads the same pages and rolls them back, the log silent. */
export function applyDiscardPolicies(db: Db, scope: string, context: DiscardApplyContext, request: DiscardApplyRequest): DiscardApplyAnswer {
  const active = discardPolicies(db).filter((policy) => policy.state === "active" && (request.policy === undefined || policy.id === request.policy));
  const policies = active.map((policy) => {
    const own = { ...request, after: request.cursors?.get(policy.id) ?? request.after };
    return request.dryRun ? dryPage(db, scope, policy, context, own) : page(db, scope, policy, context, own);
  });
  return { scope, dry_run: request.dryRun, policies };
}

function dryPage(db: Db, scope: string, policy: DiscardPolicyState, context: DiscardApplyContext, request: DiscardApplyRequest): DiscardApplied {
  try {
    db.transaction(() => {
      throw new DryRunDone({ ...page(db, scope, policy, { ...context, log: SILENT }, request), run: null });
    })();
  } catch (error) {
    if (error instanceof DryRunDone) return error.answer;
    throw error;
  }
  throw new Error("dry run ended without an answer");
}

/** Rejections by discard policies of this scope file in the zone day of `now`: those of the runs started in it (index). */
function rejectedToday(db: Db, zone: string, now: Date): number {
  const { start, end } = dayBoundsInZone(todayIn(zone, now), zone);
  return db
    .prepare("SELECT count(*) FROM discard_policy_run r JOIN discard_policy_rejection j ON j.run_id = r.id WHERE r.started_at >= ? AND r.started_at < ?")
    .pluck()
    .get(start.toISOString(), end.toISOString()) as number;
}

function page(db: Db, scope: string, policy: DiscardPolicyState, context: DiscardApplyContext, request: DiscardApplyRequest): DiscardApplied {
  const answer: DiscardApplied = { policy: policy.id, run: null, examined: 0, rejected: [], skipped: {}, stopped: null, next_after: null };
  const attestation = db.prepare("SELECT attested_by, attested_by_identity, attested_at FROM discard_policy_attestation WHERE policy_id = ?").get(policy.id) as
    | Attestation
    | undefined;
  if (attestation === undefined) throw new Error(`active discard policy ${String(policy.id)} has no attestation`);
  if (!context.attesterActive({ id: attestation.attested_by, identity: attestation.attested_by_identity }, scope)) return { ...answer, stopped: "attester-inactive" };
  const zone = context.search.zone;
  const size = context.page ?? DISCARD_PAGE;
  const rows = memberCandidates(db, policy.id, request.after, size + 1);
  const read = rows.slice(0, size);
  const limit = context.dailyLimit ?? DISCARD_DAILY_LIMIT;
  let today = rejectedToday(db, zone, context.now);
  let last: number | null = null;
  const decider: DecideContext = { grantId: attestation.attested_by, identity: attestation.attested_by_identity, now: context.now, lexical: context.lexical, structure: context.structure };
  for (const row of read) {
    if (today >= limit) {
      // The rest waits for the next zone day: the next page starts after the last one read.
      answer.stopped = "daily-limit";
      answer.next_after = last ?? (request.after > 0 ? request.after : null);
      break;
    }
    answer.examined += 1;
    last = row.seq;
    const outcome = db.transaction((): string => {
      const skip = discardSkip(db, scope, row, context, attestation.attested_at);
      if (skip !== null) return skip;
      const decided = decide(db, row.rule_id, { decision: "reject", version: row.version, reason: `${DISCARD_REASON}${String(policy.id)}` }, decider);
      if (!decided.ok) return decided.error.code;
      answer.run ??= startRun(db, policy.id, request, context.now);
      recordRejection(db, answer.run, row.rule_id);
      answer.rejected.push(decided.decided.ref);
      return "rejected";
    })();
    if (outcome === "rejected") today += 1;
    else answer.skipped[outcome] = (answer.skipped[outcome] ?? 0) + 1;
  }
  // A skipped proposal stays open and would come first again: the next page starts after the last one read.
  if (answer.stopped === null && rows.length > size) answer.next_after = last;
  if (answer.run !== null || answer.stopped === "daily-limit") context.log.info("discard-policy-applied", { scope, policy: policy.id, run: answer.run, examined: answer.examined, rejected: answer.rejected.length, stopped: answer.stopped });
  return answer;
}

function startRun(db: Db, policyId: number, request: DiscardApplyRequest, now: Date): number {
  const result = db.prepare("INSERT INTO discard_policy_run (policy_id, started_at, started_by, after_seq) VALUES (?, ?, ?, ?)").run(policyId, now.toISOString(), request.startedBy, request.after);
  return Number(result.lastInsertRowid);
}

/** The `reject` decision `decide()` just wrote on the rule and its rejected version. */
function recordRejection(db: Db, run: number, ruleId: string): void {
  const decision = db.prepare("SELECT id, new_version FROM decision WHERE rule_id = ? AND kind = 'reject' ORDER BY id DESC LIMIT 1").get(ruleId) as { id: number; new_version: number } | undefined;
  if (decision === undefined) throw new Error(`rejection of ${ruleId} has no decision`);
  db.prepare("INSERT INTO discard_policy_rejection (decision_id, run_id, rule_id, version) VALUES (?, ?, ?, ?)").run(decision.id, run, ruleId, decision.new_version);
}
