import { effectivePolicy, trustGroundsOf, type ApprovalConfig } from "../../config/approval.js";
import type { Db } from "../../db/connection.js";
import { adoptionMarking } from "../../domain/adoption.js";
import { ruleRef } from "../../domain/ids.js";
import { ensureReadings } from "../../domain/quote-check.js";
import {
  propose,
  prepareIndex,
  completeProposal,
  quoteRefusal,
  type ProposalCreated,
  type ProposalRefusal,
  type ProposeContext,
  type Refused,
} from "../../domain/proposals.js";
import type { ProposalInput, ProposalRequest } from "../../domain/proposal-schemas.js";
import { dayBoundsInZone, todayIn } from "../../domain/time.js";
import type { Logger } from "../../log.js";
import { adopt } from "./adopt.js";
import { type Classification, classify, withDroppedRelations } from "./classify.js";
import { proposalTexts } from "../../domain/kinds/proposal-texts.js";
import { resolve, type GroundAnswer, type Resolution } from "./resolve.js";
import { brakeOf, type BrakeReading } from "../../trust/sample.js";
import { RULESET } from "./ruleset.js";
import { findSecrets } from "../../security/secrets.js";
import type { QualityGatePort } from "../../contracts/ports.js";
import type { FeederConfig } from "../../config/feeders.js";
import { dismissedByPerson, hasOpenConflict, operatorSelf, type GroundVerdict, type TrustSettings } from "../../trust/grounds.js";
import type { ReleaseLinks } from "../../domain/release-links.js";

export interface IntakeContext extends ProposeContext {
  /** The configured feeders: condition 3 of `operator-self` counts only a sighting by one that reads the mailbox now. */
  feeders: readonly FeederConfig[];
  /** Told of a `quote-not-found`, however the proposal came in: such probes have a bucket of their own (D245). */
  onQuoteNotFound?: () => void;
  approval: ApprovalConfig | undefined;
  /** Process log: codes and ids only (§13). */
  log: Logger;
  /** The nightly gate (docs/memory.md §10); without one nothing is red. */
  gate?: QualityGatePort;
  /**
   * Stores the proposal and decides nothing yet: `ProposalPort.settle` classifies it once the quote
   * judge answered (docs/memory.md, "Quote support"). Secret scan and quote check still run here.
   */
  hold?: boolean;
  /** Relations the extraction left out of the statement (D502): it goes to a person, so a caller sets no `hold` beside it. */
  relationsDropped?: number;
  /** What an adoption releases (`ReleaseLinks`); the memory runtime brings it to every surface. */
  release: ReleaseLinks | undefined;
  /** `access.agent_emails` (D431): a decision by such an e-mail is no person's verdict on the sample brake (D458). */
  agentEmails: ReadonlySet<string>;
  /**
   * The standing discard policy's writer (D480, S4), handed in by `src/main.ts` through the memory runtime: run on a
   * proposal `resolve()` held, here and in `settle`. Without it, or without an active policy, nothing changes.
   */
  discard?: StandingCallDiscard;
}

/**
 * The standing discard policy's writer on one call (D480, S4): the intake (both hold points) and the source refresh, after
 * `resolve()` held the proposal `ruleId`. It reads nothing where no policy is active; else it reads the proposal again as
 * `FOLLOWED` and its heads by the proposal's own search, never every statement of the scope. Implemented by
 * `standingCallDiscarder` of `src/decision/standing-discard.ts`, handed in by `src/main.ts` through the memory runtime, so
 * no policy module here imports the writer or its matcher.
 */
export type StandingCallDiscard = (
  db: Db,
  ruleId: string,
  classification: Classification,
  scope: string,
  reading: Pick<IntakeContext, "now" | "search" | "approval" | "feeders" | "log" | "gate">,
  via: "intake" | "refresh",
) => { discarded: string } | { held: string } | null;

export type IntakeRefusal = ProposalRefusal | "secret-detected";

export type IntakeResult =
  | { ok: true; created: ProposalCreated; refs: string[] }
  | Refused
  | { ok: false; refusal: "secret-detected" };

/** The body of `422 secret-detected` (§5.2): no pattern id, no part of the value. */
export const SECRET_DETECTED_MESSAGE = "The proposal contains credentials; nothing was stored.";

/** §5.2: one `secret_finding` row with scope-level facts and no text; the source only if it is stored. */
function recordSecret(db: Db, request: ProposalInput, patterns: readonly string[], context: IntakeContext): void {
  const named = request.source.kind === "manual" ? null : request.source.id;
  const stored = named !== null && db.prepare("SELECT 1 FROM source WHERE id = ?").get(named) !== undefined;
  db.prepare(
    `INSERT INTO secret_finding (source_id, ruleset, patterns, grant_id, channel, found_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(stored ? named : null, RULESET, JSON.stringify(patterns), context.grantId, context.channel, context.now.toISOString());
}

/**
 * A grant without `read` tests quotes only against sources it stored itself; any other id answers
 * like an unknown one. Applied before the secret scan, or a link taken from a foreign source would
 * show through as `secret-detected`, and after `completeProposal`, so its checks fail as early for
 * a known id as for an unknown one.
 */
function visibleTo(db: Db, completed: ReturnType<typeof completeProposal>, context: IntakeContext): ReturnType<typeof completeProposal> {
  if (!completed.ok) return completed;
  const { source } = completed.request;
  if (source.kind === "manual" || context.rights.includes("read")) return completed;
  const feeder = db.prepare("SELECT feeder FROM source WHERE id = ?").pluck().get(source.id);
  return feeder === context.grantId ? completed : { ok: false, refusal: "source-unknown" };
}

/** Leaves the intake transaction, so nothing of a proposal with a wrong quote stays. */
class QuoteRefused extends Error {
  constructor(readonly refused: Refused) {
    super("quote refused");
  }
}

function countAuto(db: Db, start: Date, end: Date): number {
  const row = db
    .prepare("SELECT count(*) AS n FROM decision WHERE origin = 'auto' AND decided_at >= ? AND decided_at < ?")
    .get(start.toISOString(), end.toISOString()) as { n: number };
  return row.n;
}

function limitLoggedToday(db: Db, start: Date, end: Date): boolean {
  return (
    db
      .prepare("SELECT 1 FROM classification WHERE basis = 'daily-limit' AND classified_at >= ? AND classified_at < ? LIMIT 1")
      .get(start.toISOString(), end.toISOString()) !== undefined
  );
}

/** Whether a proposal was held by the brake since the verdict that engaged it, so `approval-brake` is logged once. */
function brakeLoggedSince(db: Db, since: string | null): boolean {
  return since !== null && db.prepare("SELECT 1 FROM classification WHERE basis = 'sample-brake' AND classified_at >= ? LIMIT 1").get(since) !== undefined;
}

/** What `resolveWithLimit` tells its caller of; codes and counts only (§13). */
export interface ResolveNotes {
  onLimit: (count: number) => void;
  /** The brake held a proposal; called once per engagement where the caller stores the classification (D458). */
  onBrake: (brake: Pick<BrakeReading, "judged" | "wrong">) => void;
  /**
   * The brake as the caller already read it for many resolutions in a row (the approval rerun: once a page, #409 R8);
   * absent, it is read here, once a resolution and only where row 4b is reached.
   */
  readBrake?: () => BrakeReading;
}

/**
 * `resolve()` with the scope's daily limit (§12), counted in the instance zone, and its sample brake (row 4b, D458),
 * both read only where their row is reached; the first time the limit stops a rule on a day, and the first proposal an
 * engaged brake holds, go to the process log. Every path that classifies for an adoption by mode comes here: intake,
 * the trust follow-up, the approval rerun and the source refresh (step 3b).
 */
export function resolveWithLimit(
  db: Db,
  classification: Classification,
  scope: string,
  ruleId: string,
  context: ResolveNotes & { approval: ApprovalConfig | undefined; zone: string; now: Date; ground: GroundAnswer | null; agentEmails: ReadonlySet<string> },
): Resolution {
  const { start, end } = dayBoundsInZone(todayIn(context.zone, context.now), context.zone);
  const adopted = countAuto(db, start, end);
  const limitReached = adopted >= (context.approval?.max_auto_per_day ?? 0);
  const openConflict = () => hasOpenConflict(db, ruleId);
  let brake: BrakeReading | undefined;
  const read = context.readBrake ?? ((): BrakeReading => brakeOf(db, context.now, context.agentEmails));
  const brakeEngaged = (): boolean => (brake ??= read()).engaged;
  const resolution = resolve(classification, effectivePolicy({ approval: context.approval }, scope), limitReached, context.ground, openConflict, brakeEngaged);
  if (resolution.basis === "daily-limit" && !limitLoggedToday(db, start, end)) {
    context.onLimit(adopted);
  }
  if (resolution.basis === "sample-brake" && brake !== undefined && !brakeLoggedSince(db, brake.engaged_at)) {
    context.onBrake({ judged: brake.judged, wrong: brake.wrong });
  }
  return resolution;
}

/**
 * The ground `operator-self` of a stored proposal (architecture.md §17.3), null when the scope did not switch it on; read
 * after the classification, whose mandatory exceptions stop it. `supported`: the quote-support judge answered `supported`.
 */
export function groundOf(db: Db, request: ProposalRequest, ruleId: string, classification: Classification, settings: TrustSettings & { supported: boolean }): GroundVerdict | null {
  if (!trustGroundsOf(settings.approval, request.scope).includes("operator-self")) return null;
  // A person's no stops every ground, not one of them (architecture.md §17.3 condition 1a).
  if (dismissedByPerson(db, ruleId)) return { holds: false, basis: "ask-dismissed" };
  const source = request.source.kind === "manual" ? null : { id: request.source.id, quote: request.source.quote };
  return operatorSelf(db, { scope: request.scope, ruleId, source, exceptions: classification.exceptions, supported: settings.supported }, settings);
}

export function insertClassification(db: Db, ruleId: string, version: number, c: Classification, r: Resolution, now: Date): number {
  const result = db
    .prepare(
      `INSERT INTO classification (rule_id, version, ruleset, mode, classes, exceptions, patterns, detector, sender,
         sender_basis, model, outcome, reasons, basis, classified_at, trust, trust_bases)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ruleId,
      version,
      c.ruleset,
      r.mode,
      JSON.stringify(c.classes),
      JSON.stringify(c.exceptions),
      JSON.stringify(c.patterns),
      JSON.stringify(c.detector),
      c.sender,
      c.senderBasis,
      r.outcome,
      JSON.stringify(r.reasons),
      r.basis,
      now.toISOString(),
      r.outcome === "auto" ? (r.trust ?? null) : null,
      JSON.stringify(r.trustBases ?? []),
    );
  return Number(result.lastInsertRowid);
}

/**
 * The proposal path of §6: secret scan (→ `secret-detected`, one `secret_finding` row, nothing of
 * the proposal stored), then in one transaction `propose()`, `classify()`, `resolve()`, the
 * `classification` row, for `auto` `adopt()`, and last the quote check, whose refusal undoes all of
 * it: what can fail after the check would tell a grant without `read` that its guess is right (D133).
 * The only writer of `classification` and
 * `secret_finding`. Callers log the access inside an enclosing transaction.
 */
export function intake(db: Db, input: ProposalInput, context: IntakeContext): IntakeResult {
  const screened = screenProposal(db, input, context);
  return screened.ok ? fileScreened(db, screened.request, context) : screened;
}

/**
 * What runs before anything about the store may show: the request completed from its source, a source the
 * caller may not see answered like an unknown one, and the secret scan with its finding. A caller that
 * answers from the store itself, such as the duplicate check of the proposal port, runs this first.
 */
export function screenProposal(db: Db, input: ProposalInput, context: IntakeContext): { ok: true; request: ProposalRequest } | Exclude<IntakeResult, { ok: true }> {
  // Completed first: a link taken from the stored source is scanned like one the caller wrote.
  const completed = visibleTo(db, completeProposal(db, input), context);
  const secrets = findSecrets(proposalTexts(completed.ok ? completed.request : input).map((t) => t.text));
  if (secrets.length > 0) {
    recordSecret(db, input, secrets, context);
    context.log.warn("secret-detected", { grant: context.grantId, scope: input.scope, patterns: secrets.length });
    return { ok: false, refusal: "secret-detected" };
  }
  return completed;
}

/** The rest of `intake` for a request `screenProposal` passed. */
export function fileScreened(db: Db, request: ProposalRequest, context: IntakeContext): IntakeResult {
  prepareIndex(db, context.search.lexical);
  // Outside the rollback too: a wrong quote would undo the forms, and the next probe would pay for them again.
  if (request.source.kind !== "manual") ensureReadings(db, request.source.id);
  try {
    return db.transaction((): IntakeResult => {
      const afterCheck: (() => void)[] = [];
      const filed = fileProposal(db, request, context, afterCheck);
      if (!filed.ok) return filed;
      const refused = quoteRefusal(db, request.source, context.rights) ?? rationaleRefusal(db, request, context.rights);
      if (refused !== null) {
        if (refused.diagnosis?.cause === "dense-window") context.log.warn("quote-window-too-dense", { scope: request.scope, source: request.source.kind });
        throw new QuoteRefused(refused);
      }
      for (const report of afterCheck) report();
      return filed;
    })();
  } catch (error) {
    if (!(error instanceof QuoteRefused)) throw error;
    if (error.refused.refusal === "quote-not-found") context.onQuoteNotFound?.();
    return error.refused;
  }
}

/**
 * A resolution's `rationale_quote` is checked like the quote (docs/memory.md §3): against the same
 * source, last, with the same refusal, so it tells a grant without `read` no more than the quote does.
 */
function rationaleRefusal(db: Db, request: ProposalRequest, rights: readonly string[]): Refused | null {
  if (request.kind !== "resolution" || request.source.kind === "manual") return null;
  const quote = (request.details as { rationale_quote?: unknown } | null | undefined)?.rationale_quote;
  if (typeof quote !== "string") return null;
  return quoteRefusal(db, { ...request.source, quote }, rights);
}

/**
 * The standing discard policy on a proposal `resolve()` just held at intake (D480, S4): the ref of its rejected version, or
 * null where it stays held. A refusal or a halt keeps it stored and held; the halt is logged once the intake commits.
 */
export function discardHeld(db: Db, ruleId: string, scope: string, classification: Classification, context: Pick<IntakeContext, "discard" | "now" | "search" | "approval" | "feeders" | "log" | "gate">, afterCheck: (() => void)[]): string | null {
  if (context.discard === undefined) return null;
  const outcome = context.discard(db, ruleId, classification, scope, context, "intake");
  if (outcome === null) return null;
  if ("held" in outcome) {
    afterCheck.push(() => {
      context.log.warn("standing-discard-held", { scope, via: "intake", [outcome.held]: 1 });
    });
    return null;
  }
  return ruleRef(ruleId, db.prepare("SELECT version FROM current_version WHERE rule_id = ?").pluck().get(ruleId) as number);
}

/**
 * Stores, classifies and resolves the proposal; `intake` rolls all of it back if the quote is wrong. A held proposal meets
 * the standing discard policy, except one that takes over an expired or outdated one: the port writes `proposal_replaced`
 * only after this filing, so a person's say on the predecessor (§17.8 point 3) could not be read yet. Nor one of a grant
 * without `read`, which the rerun discards later without telling the grant.
 */
function fileProposal(db: Db, request: ProposalRequest, context: IntakeContext, afterCheck: (() => void)[]): IntakeResult {
  const proposed = propose(db, request, context);
  if (!proposed.ok) return proposed;
  const { ruleId, created } = proposed;
  if (context.hold === true) return { ok: true, created: { ...created, adoption: "review", valid: false, marking: null, reasons: [] }, refs: [created.ref] };
  const { now } = context;
  const zone = context.search.zone;

  const replaces = [context.takesOverExpired, context.takesOverOutdated].filter((id) => id !== undefined);
  const found = classify(db, request, { ruleId, replaces, now, search: context.search, approval: context.approval, ...(context.gate === undefined ? {} : { gate: context.gate }) });
  // Added to what was found, so a classification that failed keeps the number too.
  const classification = withDroppedRelations(found, context.relationsDropped ?? 0);
  if (classification.error !== null) context.log.error("classify-error", { name: classification.error });

  const today = todayIn(zone, now);
  const resolution = resolveWithLimit(db, classification, request.scope, ruleId, {
    approval: context.approval,
    zone,
    now,
    // No judge ran on this path: a scope with the ground holds its proposals for the judge (`checkTrust`), so here it fails.
    ground: groundOf(db, request, ruleId, classification, { approval: context.approval, feeders: context.feeders, supported: false }),
    agentEmails: context.agentEmails,
    onLimit: (count) => {
      afterCheck.push(() => {
        context.log.info("approval-daily-limit", { scope: request.scope, count });
      });
    },
    onBrake: (brake) => {
      afterCheck.push(() => {
        context.log.info("approval-brake", { scope: request.scope, ...brake });
      });
    },
  });
  const classificationId = insertClassification(db, ruleId, 1, classification, resolution, now);

  const mode = resolution.mode;
  if (resolution.outcome === "review") {
    // A grant without `read` would learn from `rejected` that a statement saying the same stands (AM14 (d)): it stays held.
    const rejected = replaces.length === 0 && context.rights.includes("read") ? discardHeld(db, ruleId, request.scope, classification, context, afterCheck) : null;
    if (rejected !== null) {
      return { ok: true, created: { ...created, ref: rejected, status: "rejected", adoption: "discarded", valid: false, marking: null, reasons: [] }, refs: [created.ref, rejected] };
    }
    return {
      ok: true,
      created: { ...created, adoption: "review", valid: false, marking: null, reasons: resolution.reasons },
      refs: [created.ref],
    };
  }
  // resolve() yields auto in mode manual only with a ground, and a manual source always raises unchecked-quote.
  if ((mode === "manual" && resolution.trust === undefined) || request.source.kind === "manual") throw new Error("auto outcome without a mode or a source");
  const ref = adopt(db, ruleId, { id: classificationId, ruleset: classification.ruleset, mode }, { now, lexical: context.search.lexical, release: context.release });
  return {
    ok: true,
    created: {
      ...created,
      ref,
      status: "confirmed",
      adoption: "auto",
      valid: true,
      marking: adoptionMarking(today, request.source.id),
      reasons: [],
    },
    refs: [ruleRef(ruleId, 1), ref],
  };
}
