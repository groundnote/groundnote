import Database from "better-sqlite3";
import type { ApprovalConfig } from "../config/approval.js";
import { answerError, type Db } from "../db/connection.js";
import type { LexicalOptions } from "../search/lexical/options.js";
import type { PolicyPerson } from "../trust/discard.js";
import { activeStandingPolicy, DISCARD_DAILY_LIMIT, discardRejectionsToday, standingPolicies, STANDING_HITS, type JournalHit, type StandingDiscardState, type StandingHit } from "../trust/standing-discard.js";
import { decide, STANDING_DISCARD_REASON } from "./decide.js";
import type { Classification } from "./policy/classify.js";
import { callPage, type DuplicatePage, type Head } from "./policy/duplicate-original.js";
import { standingMatch, type StandingDiscard, type StandingMatch, type StandingOutcome, type StandingVia } from "./policy/standing-match.js";
import { followedRow, type PairReading } from "./policy/trust-refresh.js";

/*
 * The standing discard policy (docs/approval-modes.md §17.8, D480, E-046): the person's attestation and revocation, and
 * the discard itself, the only writer of `standing_discard_policy`, `standing_discard_revocation` and
 * `standing_discard_rejection`. `attestStandingDiscard` and `revokeStandingDiscard` are the one entry of every person
 * channel: the ops routes behind the CLI (`src/main.ts`) and the approval page (`src/approval/discard-routes.ts`), S6.
 * Agents never attest or revoke (AGENTS.md).
 * The discard is a normal `reject` through `decide()` as the attesting person with the reserved reason
 * `discard-policy:standing-<id>:<hit>`, so it writes a decision, a rejected version and its `rejected_fts` row exactly as
 * a person's reject; it never adopts (invariant 12). Reached from `src/main.ts` alone, which hands
 * {@link standingDiscarder} to the approval rerun and {@link standingCallDiscarder} to the intake and the source refresh.
 */

export type StandingRefusal =
  | { status: 400; code: "no-hits" | "hits-conflict" }
  | { status: 403; code: "not-a-person" | "not-a-decider" }
  | { status: 404; code: "not-found" }
  | { status: 409; code: "scope-mismatch" | "already-active" | "already-revoked" };

export type StandingPolicyOutcome = { ok: true; policy: StandingDiscardState } | { ok: false; error: StandingRefusal };

/** What the person names when attesting: the scope typed again and the hits. */
export interface StandingAttest {
  scope: string;
  hits: readonly StandingHit[];
}

/** What the attestation reads beside the scope file: the time, and the test each discard repeats (`attesterActive`). */
export interface StandingAttestContext {
  now: Date;
  /** Whether the grant is an active person grant with `decide` in the scope, no agent's (`personStillDecides`). */
  decides: (grant: { id: string; identity: string }, scope: string) => boolean;
}

/** The hits the table stores (scope 0072), in its order; `volume-any` is `volume` with the flag of 0077. */
const JOURNAL_HITS: readonly JournalHit[] = ["duplicate", "volume"];

function isPerson(person: PolicyPerson): boolean {
  return person.grantId.startsWith("person:") && !person.agentEmails.has(person.identity.toLowerCase());
}

function current(db: Db, id: number): StandingDiscardState {
  const policy = standingPolicies(db).find((p) => p.id === id);
  if (policy === undefined) throw new Error(`standing discard policy ${String(id)} is not stored`);
  return policy;
}

/** The person's attestation: the scope typed again, the hits named; at most one active policy per scope file. */
export function attestStandingDiscard(db: Db, scope: string, person: PolicyPerson, request: StandingAttest, context: StandingAttestContext): StandingPolicyOutcome {
  if (!isPerson(person)) return { ok: false, error: { status: 403, code: "not-a-person" } };
  // P-10574: a person without the right to decide here would store a policy that never discards (`attester-inactive`)
  // and still block the real attestation as `already-active` until someone revoked it.
  if (!context.decides({ id: person.grantId, identity: person.identity }, scope)) return { ok: false, error: { status: 403, code: "not-a-decider" } };
  if (request.scope !== scope) return { ok: false, error: { status: 409, code: "scope-mismatch" } };
  // An attestation naming no hit would discard nothing and still block the next one as `already-active` (P-10574).
  if (!STANDING_HITS.some((hit) => request.hits.includes(hit))) return { ok: false, error: { status: 400, code: "no-hits" } };
  // `volume-any` is `volume` at any place, attested on its own (E-083): naming both leaves open which one the person means.
  const anywhere = request.hits.includes("volume-any");
  if (anywhere && request.hits.includes("volume")) return { ok: false, error: { status: 400, code: "hits-conflict" } };
  const hits = JOURNAL_HITS.filter((hit) => request.hits.includes(hit) || (hit === "volume" && anywhere)).join("+");
  return db.transaction((): StandingPolicyOutcome => {
    if (activeStandingPolicy(db) !== undefined) return { ok: false, error: { status: 409, code: "already-active" } };
    const result = db
      .prepare("INSERT INTO standing_discard_policy (hits, attested_at, attested_by, attested_by_identity, via, volume_anywhere) VALUES (?, ?, ?, ?, ?, ?)")
      .run(hits, context.now.toISOString(), person.grantId, person.identity, person.via, anywhere ? 1 : 0);
    return { ok: true, policy: current(db, Number(result.lastInsertRowid)) };
  })();
}

/** The person's revocation: the next discard reads no active policy; what it discarded stays rejected (§17.8). */
export function revokeStandingDiscard(db: Db, person: PolicyPerson, id: number, now: Date): StandingPolicyOutcome {
  if (!isPerson(person)) return { ok: false, error: { status: 403, code: "not-a-person" } };
  return db.transaction((): StandingPolicyOutcome => {
    if (db.prepare("SELECT 1 FROM standing_discard_policy WHERE id = ?").get(id) === undefined) return { ok: false, error: { status: 404, code: "not-found" } };
    if (activeStandingPolicy(db)?.id !== id) return { ok: false, error: { status: 409, code: "already-revoked" } };
    db.prepare("INSERT INTO standing_discard_revocation (policy_id, revoked_at, revoked_by, revoked_by_identity, via) VALUES (?, ?, ?, ?, ?)").run(id, now.toISOString(), person.grantId, person.identity, person.via);
    return { ok: true, policy: current(db, id) };
  })();
}

export interface StandingDiscardContext {
  lexical: LexicalOptions;
  approval: ApprovalConfig | undefined;
  /** Whether the attesting person's grant is still an active person grant with `decide` in the scope, no agent's (D431). */
  attesterActive: (grant: { id: string; identity: string }, scope: string) => boolean;
  /** {@link DISCARD_DAILY_LIMIT} unless a test sets it. */
  dailyLimit?: number;
}

/** The discard every caller runs, in its own transaction, on a proposal `resolve()` held. */
export function standingDiscarder(context: StandingDiscardContext): StandingDiscard {
  return (db, row, classification, page, via) => discardOne(db, row, classification, page, via, context);
}

/**
 * The discard of one call (intake, settle, source refresh) on a proposal `resolve()` held, in the caller's transaction:
 * the `StandingCallDiscard` of `src/decision/policy/intake.ts`, which this file does not import.
 */
export function standingCallDiscarder(context: StandingDiscardContext): (db: Db, ruleId: string, classification: Classification, scope: string, reading: PairReading, via: "intake" | "refresh") => StandingOutcome {
  return (db, ruleId, classification, scope, reading, via) => {
    // Without a policy nothing is read: an intake stays exactly as before (D480).
    if (activeStandingPolicy(db) === undefined) return null;
    // A proposal a judge still waits for, that supersedes, or was decided or erased meanwhile is no `FOLLOWED` row (S3).
    const row = followedRow(db, ruleId);
    return row === undefined ? null : discardOne(db, row, classification, callPage(scope, reading), via, context);
  };
}

/**
 * The refusals of the triggers of scope 0072 and 0073 that say the matcher and the database disagree (§17.8): the
 * original gone or kept, the policy revoked or the reason no longer admitted, a person's say, a wait, a debt, a
 * replacement. Each is an outcome of the discard; any other error is a fault and propagates.
 */
const REFUSALS: ReadonlySet<string> = new Set(["original-gone", "is-original", "policy-revoked", "reason-reserved", "person-ask", "decided", "waiting", "commitment-due", "supersedes"]);

const refusedByTrigger = (error: unknown): boolean => error instanceof Database.SqliteError && error.code === "SQLITE_CONSTRAINT_TRIGGER" && REFUSALS.has(error.message);

function discardOne(db: Db, row: Head, classification: Classification, page: DuplicatePage, via: StandingVia, context: StandingDiscardContext): StandingOutcome {
  const policy = activeStandingPolicy(db);
  if (policy === undefined) return null;
  const match = standingMatch(db, row, classification, policy.hits, page);
  if (match === null) return null;
  if (!context.attesterActive({ id: policy.attested_by, identity: policy.attested_by_identity }, page.scope)) return { held: "attester-inactive" };
  const { now, search } = page.context;
  if (discardRejectionsToday(db, search.zone, now) >= (context.dailyLimit ?? DISCARD_DAILY_LIMIT)) return { held: "daily-limit" };
  // A savepoint of its own: a refusal rolls back this discard alone, never the caller's transaction (unless it lost it, D482).
  const write = db.transaction((): StandingOutcome => reject(db, row, policy, match, page, via, context));
  return answerError<StandingOutcome>(db, write, (error) => {
    if (refusedByTrigger(error)) return { held: "refused" };
    throw error;
  });
}

function reject(db: Db, row: Head, policy: StandingDiscardState, match: StandingMatch, page: DuplicatePage, via: StandingVia, context: StandingDiscardContext): StandingOutcome {
  const { now, search, log } = page.context;
  const decided = decide(
    db,
    row.rule_id,
    { decision: "reject", version: row.version, reason: `${STANDING_DISCARD_REASON}${String(policy.id)}:${match.hit}` },
    {
      grantId: policy.attested_by,
      identity: policy.attested_by_identity,
      now,
      lexical: context.lexical,
      structure: { approval: context.approval, scope: page.scope, zone: search.zone, log },
    },
  );
  if (!decided.ok) throw new Error(`standing discard of ${row.rule_id} refused: ${decided.error.code}`);
  const decision = db.prepare("SELECT id, new_version, decided_at FROM decision WHERE rule_id = ? AND kind = 'reject' ORDER BY id DESC LIMIT 1").get(row.rule_id) as { id: number; new_version: number; decided_at: string };
  db.prepare("INSERT INTO standing_discard_rejection (decision_id, policy_id, hit, rule_id, version, original_rule_id, discarded_at, via) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    decision.id,
    policy.id,
    match.hit,
    row.rule_id,
    decision.new_version,
    match.original,
    decision.decided_at,
    via,
  );
  // Counted under the hit the person attested: `volume` of a policy for `volume-any` is that hit.
  return { discarded: match.hit === "volume" && policy.hits.includes("volume-any") ? "volume-any" : match.hit };
}
