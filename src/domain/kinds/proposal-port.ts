import { quoteSupportEffect } from "../../contracts/extraction.js";
import type { EntryRef } from "../../contracts/kinds.js";
import type { EntryProposal, ProposalPort, ProposalResult, QualityGatePort, QuoteSupportPort } from "../../contracts/ports.js";
import { answerError, type Db } from "../../db/connection.js";
import { adopt } from "../../decision/policy/adopt.js";
import { FIRST_MARK, followPair, followSentSightings, type SightingMark, type TrustRerunContext } from "../../decision/policy/trust-refresh.js";
import { classify } from "../../decision/policy/classify.js";
import { discardHeld, fileScreened, groundOf, insertClassification, intake, resolveWithLimit, screenProposal, type IntakeContext, type IntakeResult } from "../../decision/policy/intake.js";
import { MANDATORY_EXCEPTIONS, trustGroundsOf, type MandatoryException } from "../../config/approval.js";
import { endLink, endLinksFrom, linkCorroboration } from "../../graph/links.js";
import { duplicateCandidates } from "../../search/duplicates.js";
import { parseRuleRef, ruleRef } from "../ids.js";
import { RULE_NOT_REDACTED, windowSendable } from "../redacted.js";
import { hasNewerOwnVersion, latestSourceVersion } from "../source-read.js";
import { isDiscardOriginal } from "../../trust/standing-discard.js";
import { recordSupported } from "../../trust/supported.js";
import type { ProposalInput, ProposalRequest } from "../proposal-schemas.js";
import { quoteFromAttachment, quoteKey } from "../quote-check.js";
import { quoteRefusal } from "../proposals.js";
import { NO_RELATION_DROPPED } from "./dropped-relations.js";
import { causesOf, fileProposalLinks, type FileProposalLink, type LinkTally } from "./proposal-links.js";
import { isOpenWhereStated, sameStatementKey, statementKey } from "./same-statement.js";
import { requestOf, sourceKindOf, storedStatement, type StoredRow } from "./stored-request.js";
import { rationaleQuote, supportWindow, type BuiltWindow, type WindowQuery } from "./support-window.js";

/**
 * `ProposalPort` on `intake()` (docs/memory.md §2, "Quote support"). `propose` runs intake and never a
 * judge; where the scope's `jev_uses` holds `support` it only stores and answers `waiting`, and
 * `settle` judges after the commit, then classifies and resolves anew against mode, exceptions and
 * gates as they stand. The duplicate key is per source, normalized quote and kind.
 */

export interface KindsProposalDeps {
  /** The scope file; the port never opens a scope the proposal does not name. */
  open(scope: string): Db;
  /** The intake context of the caller's channel and grant, built by the surface that proposes. */
  context(proposal: EntryProposal): IntakeContext;
  /** The same context for a settle, which has no caller: the policy acts. */
  settleContext(scope: string): Omit<IntakeContext, "grantId" | "rights" | "channel"> & Pick<IntakeContext, "channel">;
  judge: QuoteSupportPort;
  supportOn(scope: string): boolean;
  gate?: QualityGatePort;
  /** The grant extraction proposals are filed under; only its never-confirmed proposals retire with a new source version (D410). */
  extractionGrant: string;
  /** Files the links a proposal names (D416); required, so a fixture without it cannot drop them unseen. */
  links: FileProposalLink;
  /** The window of the stored source; a test may stand in for the source tables. */
  window?: (db: Db, query: WindowQuery) => BuiltWindow;
}

function inputOf(proposal: EntryProposal): ProposalInput | null {
  const { body, source, scope } = proposal;
  const kind = sourceKindOf(source.id);
  if (kind === null) return null;
  const head = {
    scope,
    kind: body.kind,
    statement: body.statement,
    said_at: body.said_at,
    speaker: body.speaker,
    relations: body.relations,
    keywords: body.keywords,
    valid_from: body.valid_from,
    expires_on: null,
    supersedes: body.supersedes === null ? null : body.supersedes.replace(/^rule\//, "").replace(/@\d+$/, ""),
    details: body.details,
    reading: body.reading,
  };
  if (kind === "manual") return { ...head, source: { kind, quote: source.quote, link: source.link } };
  if (kind === "jamie") return { ...head, source: { kind, id: source.id, quote: source.quote, timestamp_s: source.timestamp_s ?? 0, link: source.link } };
  return { ...head, source: { kind, id: source.id, quote: source.quote, link: source.link } };
}


/** The exceptions of this phase name the newest cause first: a held quote or a red gate, then the rest. */
const FIRST_NAMED: readonly string[] = ["quote-support", "quality-gate", "volume"];

/** What sent the proposal to a person, as `ProposalResult.exception` names it. */
export function reportedException(exceptions: readonly string[]): string | null {
  return FIRST_NAMED.find((e) => exceptions.includes(e)) ?? exceptions[0] ?? null;
}

function storedException(db: Db, ruleId: string, version: number): string | null {
  const stored = db.prepare("SELECT exceptions FROM classification WHERE rule_id = ? AND version = ?").pluck().get(ruleId, version) as string | undefined;
  return stored === undefined ? null : reportedException(JSON.parse(stored) as string[]);
}

/** The quote or a resolution's `rationale_quote` stands in a mail attachment: the proposal goes to a person (D414). */
function quotesFromAttachment(db: Db, sourceId: string, quote: string, kind: string, details: unknown): boolean {
  const rationale = rationaleQuote(kind, details);
  return quoteFromAttachment(db, sourceId, quote) || (rationale !== null && quoteFromAttachment(db, sourceId, rationale));
}

const NOT_WAITING: ProposalResult = { outcome: "refused", code: "not-waiting", remedy: "Only a waiting proposal can be settled." };

function refusedOf(result: Exclude<IntakeResult, { ok: true }>): ProposalResult {
  const code = result.refusal;
  return { outcome: "refused", code, remedy: ("remedy" in result ? result.remedy : undefined) ?? REMEDY[code] ?? "Correct the proposal and propose again." };
}

/**
 * `intake()` for an agent surface (`propose_rule`, `POST /v1/proposals`) inside its transaction, with the
 * hold of "Quote support": where `context.hold` is set, or the quote or a resolution's `rationale_quote` stands in a mail attachment (D414), the proposal is only stored and waits for
 * `settle`, like one that came through `propose`, so no surface adopts without a verdict. The answer keeps
 * the surface's shape (`adoption: review`). No duplicate key is written: a surface names possible
 * duplicates itself, and a key an agent wrote would answer the extractor's own proposal of that quote as a
 * `duplicate` of the agent's statement (D351). The caller kicks `settle` after the commit.
 */
export function intakeForSurface(db: Db, input: ProposalInput, context: IntakeContext, canRead: boolean): IntakeResult {
  const hold = context.hold === true || (input.source.kind === "mail" && quotesFromAttachment(db, input.source.id, input.source.quote, input.kind, input.details));
  const result = intake(db, input, { ...context, hold });
  if (!result.ok) return result;
  const ruleId = result.created.ref.replace(/^rule\//, "").replace(/@\d+$/, "");
  if (hold) db.prepare("INSERT INTO proposal_wait (rule_id, can_read, since) VALUES (?, ?, ?)").run(ruleId, canRead ? 1 : 0, context.now.toISOString());
  return result;
}

/**
 * The current version of `ruleId` is an expired proposal (`expired_proposal`, migration 0030) that nothing replaced yet:
 * a replaced one has its one `proposal_replaced` row, so taking its key over again would fail on the primary key (D410).
 */
function isExpired(db: Db, ruleId: string): boolean {
  return (
    db.prepare("SELECT 1 FROM expired_proposal x WHERE x.rule_id = ? AND NOT EXISTS (SELECT 1 FROM proposal_replaced p WHERE p.rule_id = x.rule_id)").get(ruleId) !==
    undefined
  );
}

/**
 * The open extraction proposals of `sourceId` filed from a source version older than `version` (D410): version 1 by the
 * extractor, never anything but `proposed` (so neither adopted nor demoted by a refresh), not replaced, not redacted.
 * The version a proposal was filed from is its `proposed` check, never the newest check: a refresh moves that one on.
 * An expired one is retired too: the newest version no longer says its quote, so a restore would bring back a proposal
 * nothing in the source stands behind (`restoreProposal` answers `source-version-replaced`), and its key is freed.
 */
function outdatedProposals(db: Db, sourceId: string, version: number, grant: string, ruleId: string | null): { rule_id: string; version: number }[] {
  return db
    .prepare(
      `SELECT c.rule_id, c.version FROM rule r JOIN current_version c ON c.rule_id = r.id
         JOIN rule_version v1 ON v1.rule_id = r.id AND v1.version = 1
         JOIN rule_source_check k ON k.rule_id = r.id AND k.outcome = 'proposed'
        WHERE c.source_id = ? AND (? IS NULL OR r.id = ?) AND c.status = 'proposed' AND v1.changed_by = ? AND k.source_version < ?
          AND NOT EXISTS (SELECT 1 FROM rule_version o WHERE o.rule_id = r.id AND o.status <> 'proposed')
          AND NOT EXISTS (SELECT 1 FROM proposal_replaced x WHERE x.rule_id = r.id)
          AND ${RULE_NOT_REDACTED}
        ORDER BY r.seq`,
    )
    .all(sourceId, ruleId, ruleId, grant, version) as { rule_id: string; version: number }[];
}

/**
 * Whether `request` may take the place of `known`: nothing was rejected behind `known`, or it says the same by the one
 * definition the discard measurement uses (`sameStatementKey`, D481), so the statement others stood behind stays (D480).
 * One that lost a relation says the same as none (D502).
 */
function successorSays(db: Db, scope: string, known: string, request: ProposalRequest, dropped: number): boolean {
  if (!isDiscardOriginal(db, known)) return true;
  if (dropped > 0) return false;
  const row = db.prepare("SELECT * FROM current_version WHERE rule_id = ?").get(known) as StoredRow;
  if (row.kind !== request.kind) return false;
  const held = sameStatementKey(row.kind, storedStatement(scope, row));
  return held !== null && held === sameStatementKey(request.kind, { ...request, applies_when: request.reading?.applies_when ?? null });
}

/**
 * Written only here (D393, D410); a waiting one leaves the wait list with it, so `settle` answers `not-waiting`. Replaced
 * without a successor, it gives its `proposal_key` up: the quote, said again in a later version, is filed anew instead of
 * answering `duplicate` with a proposal nobody can decide any more. Its links end with it (D416).
 */
function replace(db: Db, ruleId: string, version: number, by: string | null, sourceVersion: number | null, at: Date, cause: "expired" | "source-version" | "corroborated" = sourceVersion === null ? "expired" : "source-version"): void {
  db.prepare("INSERT INTO proposal_replaced (rule_id, version, by_rule_id, cause, source_version, replaced_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    ruleId,
    version,
    by,
    cause,
    sourceVersion,
    at.toISOString(),
  );
  if (sourceVersion !== null) db.prepare("DELETE FROM proposal_wait WHERE rule_id = ?").run(ruleId);
  if (by === null) db.prepare("DELETE FROM proposal_key WHERE rule_id = ?").run(ruleId);
  // The further evidence of the same statement (D437) goes with the key to the successor. A key of another source (V8)
  // was set on a confirmed rule; should a source refresh have sent that rule back to proposed and it is replaced now,
  // the key follows too and is given up on that source's next run (`releaseStaleCorroboration`).
  else db.prepare("UPDATE proposal_key SET rule_id = ? WHERE rule_id = ?").run(by, ruleId);
  endLinksFrom(db, `rule/${ruleId}`, at);
}

/**
 * The ground `two-sources` adopted `headId` on the independence of `other` (architecture.md §17.4, decision A): the other
 * proposal becomes the evidence `source/<its source> corroborates rule/<head>`, as V8 files a repeat of a confirmed head,
 * and is replaced with cause `corroborated`. Its quote and place stay in its own version, read through
 * `proposal_replaced.by_rule_id` (residual R13). Its key goes to the head, so the source's next run answers `duplicate`
 * while the head is confirmed and files the statement anew once it is not (`releaseStaleCorroboration`).
 */
export function absorbCorroborating(db: Db, scope: string, other: { ruleId: string; version: number; sourceId: string }, headId: string, at: Date): void {
  linkCorroboration({ db, scope, now: at }, other.sourceId, headId);
  replace(db, other.ruleId, other.version, headId, null, at, "corroborated");
}

/**
 * D437: the head that `proposal_key` holds for `sourceId` and the kind (any version, any quote) whose `statementKey` equals
 * the proposal's, first filed first. Nothing leaves the scope file; no search, no model call. A proposal that sets
 * `supersedes`, misses a part of its key or lost a relation (`dropped`, D502) matches nothing, nor does a head that lost one. Only the same `speaker` as stored matches: in an untrusted
 * transcript a second speaker repeating a claim is no evidence that the first one made it.
 */
function sameStatementHead(db: Db, scope: string, sourceId: string, request: ProposalRequest, dropped: number): string | undefined {
  if (request.supersedes !== null || dropped > 0) return undefined;
  const wanted = statementKey(request.kind, request);
  if (wanted === null) return undefined;
  const heads = db
    .prepare(
      `SELECT c.* FROM current_version c JOIN rule r ON r.id = c.rule_id
        WHERE c.rule_id IN (SELECT rule_id FROM proposal_key WHERE source_id = ? AND kind = ?) AND c.speaker IS ? AND ${NO_RELATION_DROPPED} ORDER BY r.seq`,
    )
    .all(sourceId, request.kind, request.speaker) as StoredRow[];
  return heads.find((row) => statementKey(row.kind, requestOf(scope, row)) === wanted)?.rule_id;
}

/** Candidates the stage-a search hands the cross-source match; an exact repeat has coverage 1 and ranks first. */
const CORROBORATION_CANDIDATES = 20;

/**
 * V8 (architecture.md §17.4, docs/proposals/same-statement-corroboration.md): the head of another source whose
 * `statementKey` equals the proposal's, first filed first. A head is a confirmed rule (an open proposal may be the
 * suspicious one a person rejects, which would swallow this statement: security review S1), of the same kind, not
 * redacted, its source not redacted; a commitment or question only while `open`.
 * A proposal that sets `supersedes`, misses a part of its key or lost a relation (`dropped`, D502) matches nothing, nor does
 * a rule that lost one: when in doubt, a new entry.
 */
function corroboratedHead(db: Db, scope: string, sourceId: string, request: ProposalRequest, dropped: number, context: IntakeContext): { ruleId: string; version: number } | undefined {
  if (request.supersedes !== null || dropped > 0) return undefined;
  const wanted = statementKey(request.kind, request);
  if (wanted === null) return undefined;
  const candidates = duplicateCandidates(db, { statement: request.statement, keywords: [] }, [], context.search, context.now, CORROBORATION_CANDIDATES);
  const head = db.prepare(
    `SELECT c.*, r.seq AS seq FROM current_version c JOIN rule r ON r.id = c.rule_id
      WHERE c.rule_id = ? AND c.kind = ? AND c.source_id <> ? AND c.status = 'confirmed'
        AND ${RULE_NOT_REDACTED} AND ${NO_RELATION_DROPPED}
        AND NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'source/' || c.source_id)`,
  );
  const matches = candidates
    .map((candidate) => head.get(candidate.row.rule_id, request.kind, sourceId) as (StoredRow & { seq: number }) | undefined)
    .filter((row): row is StoredRow & { seq: number } => row !== undefined && isOpenWhereStated(row) && statementKey(row.kind, requestOf(scope, row)) === wanted)
    .sort((a, b) => a.seq - b.seq);
  const first = matches[0];
  return first === undefined ? undefined : { ruleId: first.rule_id, version: first.version };
}

/**
 * The key of a source that corroborates another source's rule (V8) answers only while that rule is still a confirmed
 * head. Once a person rejected, revoked or replaced it, or it was redacted, the key is given up and the link ends, so
 * the source's own statement is filed on this run instead of answering `duplicate` for good (security review S1).
 */
function releaseStaleCorroboration(db: Db, sourceId: string, ruleId: string, at: Date): boolean {
  const head = db
    .prepare(
      `SELECT c.source_id, c.status FROM current_version c JOIN rule r ON r.id = c.rule_id WHERE c.rule_id = ? AND ${RULE_NOT_REDACTED}
          AND NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'source/' || c.source_id)`,
    )
    .get(ruleId) as { source_id: string; status: string } | undefined;
  if (head?.source_id === sourceId) return false;
  if (head?.status === "confirmed") return false;
  db.prepare("DELETE FROM proposal_key WHERE source_id = ? AND rule_id = ?").run(sourceId, ruleId);
  const open = db.prepare("SELECT id FROM link WHERE from_ref = ? AND type = 'corroborates' AND to_ref = ? AND valid_to IS NULL").pluck().all(`source/${sourceId}`, `rule/${ruleId}`) as string[];
  for (const id of open) endLink(db, id, at);
  return true;
}

/** What `take` commits, and the links it filed, for the log line after the commit. */
interface Taken {
  answer: ProposalResult;
  filed: { ruleId: string; tally: LinkTally } | null;
}

export class KindsProposalPort implements ProposalPort {
  constructor(private readonly deps: KindsProposalDeps) {}

  propose(proposal: EntryProposal): Promise<ProposalResult> {
    return Promise.resolve(this.take(proposal));
  }

  private take(proposal: EntryProposal): ProposalResult {
    const input = inputOf(proposal);
    if (input === null) return { outcome: "refused", code: "source-unknown", remedy: "Name a stored source." };
    const db = this.deps.open(proposal.scope);
    const relationsDropped = proposal.relations_dropped ?? 0;
    // A quote or rationale from a mail attachment waits for `settle` even where support is off: it goes to a person (D414).
    // One that lost a relation goes to a person whatever the judge says, and only its classification keeps the number, so it
    // is classified now (D502).
    const hold =
      relationsDropped === 0 &&
      (this.deps.supportOn(proposal.scope) || (input.source.kind === "mail" && quotesFromAttachment(db, proposal.source.id, proposal.source.quote, input.kind, input.details)));
    const context: IntakeContext = { ...this.deps.context(proposal), hold, relationsDropped, ...(this.deps.gate === undefined ? {} : { gate: this.deps.gate }) };
    // The id the writer stores: a manual source is the caller's own `manual:<grant>`, whatever id it named.
    const sourceId = input.source.kind === "manual" ? `manual:${context.grantId}` : proposal.source.id;
    const key = [sourceId, quoteKey(proposal.source.quote), proposal.body.kind] as const;
    const { answer, filed } = db.transaction((): Taken => {
      // Screened first: a duplicate answers from the store, so it must not show a source the caller may not see.
      const screened = screenProposal(db, input, context);
      if (!screened.ok) return { answer: refusedOf(screened), filed: null };
      const keyed = db.prepare("SELECT rule_id FROM proposal_key WHERE source_id = ? AND quote_sha256 = ? AND kind = ?").pluck().get(...key) as string | undefined;
      const byQuote = keyed !== undefined && releaseStaleCorroboration(db, sourceId, keyed, context.now) ? undefined : keyed;
      // The same statement under another quote of the same source takes the path of a quote hit (D437).
      const byStatement = byQuote === undefined && proposal.origin.by === "extraction" ? sameStatementHead(db, proposal.scope, sourceId, screened.request, relationsDropped) : undefined;
      const known = byQuote ?? byStatement;
      const expired = known !== undefined && isExpired(db, known);
      // The same quote extracted from a newer own version takes the key over (D410); the outdated one is replaced.
      const outdated = !expired && known !== undefined && this.outdatedBy(db, known, proposal, context.grantId);
      // An expired proposal (D393) no longer answers for its quote: the new one takes the key over.
      if (known !== undefined && !expired && !outdated) {
        const version = db.prepare("SELECT max(version) FROM rule_version WHERE rule_id = ?").pluck().get(known) as number;
        if (byStatement === undefined) return { answer: { outcome: "duplicate", ref: ruleRef(known, version) }, filed: null };
        // The approval page counts it: a further quote must stand in its source like the quote of a filed proposal (S15).
        const refused = quoteRefusal(db, screened.request.source, context.rights);
        if (refused !== null) {
          if (refused.diagnosis?.cause === "dense-window") context.log.warn("quote-window-too-dense", { scope: proposal.scope, source: input.source.kind });
          if (refused.refusal === "quote-not-found") context.onQuoteNotFound?.();
          return { answer: refusedOf(refused), filed: null };
        }
        // The new quote is a further piece of evidence of the head: its next run answers from `proposal_key` at once.
        db.prepare("INSERT INTO proposal_key (source_id, quote_sha256, kind, rule_id) VALUES (?, ?, ?, ?)").run(...key, known);
        return { answer: { outcome: "duplicate", ref: ruleRef(known, version), match: "statement" }, filed: null };
      }
      // V8: the same statement of another source corroborates its head instead of filing a second proposal. Not where
      // the proposal would wait (`hold`): the code-written link counts at once, so nobody would have judged that the new
      // quote carries the statement, neither the judge nor, for an attachment's quote, a person (V8 review R1).
      const corroborated =
        known === undefined && !hold && proposal.origin.by === "extraction" ? corroboratedHead(db, proposal.scope, sourceId, screened.request, relationsDropped, context) : undefined;
      if (corroborated !== undefined) {
        // The source's quote must stand in it like the quote of a filed proposal: the link counts as evidence (S15).
        const refused = quoteRefusal(db, screened.request.source, context.rights);
        if (refused !== null) {
          if (refused.diagnosis?.cause === "dense-window") context.log.warn("quote-window-too-dense", { scope: proposal.scope, source: input.source.kind });
          if (refused.refusal === "quote-not-found") context.onQuoteNotFound?.();
          return { answer: refusedOf(refused), filed: null };
        }
        // A second run of the same mail answers `duplicate` from the key at once.
        db.prepare("INSERT INTO proposal_key (source_id, quote_sha256, kind, rule_id) VALUES (?, ?, ?, ?)").run(...key, corroborated.ruleId);
        const link = linkCorroboration({ db, scope: proposal.scope, now: context.now }, sourceId, corroborated.ruleId);
        return { answer: { outcome: "corroborated", ref: ruleRef(corroborated.ruleId, corroborated.version), link }, filed: null };
      }
      // Taking over the key of an expired or outdated proposal is what the source limit lets past (D393, D410).
      // D480: what others were rejected behind holds their statement; another statement of its quote is filed beside it.
      const keeps = known !== undefined && outdated && !successorSays(db, proposal.scope, known, screened.request, relationsDropped);
      const filing = known === undefined || keeps ? context : expired ? { ...context, takesOverExpired: known } : { ...context, takesOverOutdated: known };
      const result = fileScreened(db, screened.request, filing);
      if (!result.ok) return { answer: refusedOf(result), filed: null };
      const ruleId = result.created.ref.replace(/^rule\//, "").replace(/@\d+$/, "");
      db.prepare(
        "INSERT INTO proposal_key (source_id, quote_sha256, kind, rule_id) VALUES (?, ?, ?, ?) ON CONFLICT (source_id, quote_sha256, kind) DO UPDATE SET rule_id = excluded.rule_id",
      ).run(...key, ruleId);
      // The predecessor is replaced, not only outranked: it counts, refreshes and decides no more (D393, D410).
      if (known !== undefined && !keeps) {
        const version = db.prepare("SELECT version FROM current_version WHERE rule_id = ?").pluck().get(known) as number;
        replace(db, known, version, ruleId, outdated ? proposal.source.version : null, context.now);
      }
      if (hold) {
        const canRead = proposal.origin.by === "extraction" || proposal.origin.can_read;
        db.prepare("INSERT INTO proposal_wait (rule_id, can_read, since) VALUES (?, ?, ?)").run(ruleId, canRead ? 1 : 0, context.now.toISOString());
      }
      // Last, so a link sees its rule as it stands: adopted, proposed or waiting (D416, D309).
      const tally = fileProposalLinks(db, this.deps.links, proposal, ruleId, context.grantId, context.now);
      const dropped = tally.dropped > 0 ? { links_dropped: tally.dropped } : {};
      const taken: ProposalResult = hold
        ? { outcome: "waiting", ref: ruleRef(ruleId, 1), ...dropped }
        : { outcome: "created", ref: result.created.ref, status: result.created.status, exception: result.created.status === "rejected" ? null : storedException(db, ruleId, 1), ...dropped };
      return { answer: taken, filed: { ruleId, tally } };
    })();
    // After the commit: a line about a rolled-back filing would name a rule that does not exist.
    if (filed !== null && filed.tally.dropped + filed.tally.cut > 0) {
      const { tally } = filed;
      context.log.warn("proposal-links", { scope: proposal.scope, rule: filed.ruleId, filed: tally.filed, dropped: tally.dropped, causes: causesOf(tally), cut: tally.cut });
    }
    // How often the extraction met a statement of its own source again (D437). No text and no source id: a mail's id is
    // its Message-ID, which the sender chooses (D119).
    if (answer.outcome === "duplicate" && answer.match === "statement" && proposal.origin.by === "extraction") {
      context.log.info("proposal-same-statement", { ref: answer.ref, job: proposal.origin.job });
    }
    if (answer.outcome === "corroborated" && proposal.origin.by === "extraction") {
      context.log.info("proposal-corroborated", { ref: answer.ref, link: answer.link, job: proposal.origin.job });
    }
    return answer;
  }

  /** `known` is an extraction proposal of an older own version than the one this extraction proposal comes from. */
  private outdatedBy(db: Db, known: string, proposal: EntryProposal, grant: string): boolean {
    const version = proposal.source.version;
    if (proposal.origin.by !== "extraction" || version === null || grant !== this.deps.extractionGrant) return false;
    return outdatedProposals(db, proposal.source.id, version, grant, known).length > 0;
  }

  /**
   * D410: the job of the newest own version of `source` ended `done` or `empty`, so what it did not extract again is
   * no longer said there. Its outdated extraction proposals are replaced without a successor, except one others were
   * rejected behind (D480), which stays for a person. A job of a version that a newer own one overtook, or a job that is
   * not of this source and version, retires nothing.
   */
  retireOutdated(scope: string, source: string, version: number, job: string): number {
    const db = this.deps.open(scope);
    const now = this.deps.settleContext(scope).now;
    return db.transaction((): number => {
      if (db.prepare("SELECT 1 FROM extraction_job WHERE id = ? AND source_id = ? AND source_version = ?").get(job, source, version) === undefined) return 0;
      if (hasNewerOwnVersion(db, source, version)) return 0;
      const rows = outdatedProposals(db, source, version, this.deps.extractionGrant, null).filter((row) => !isDiscardOriginal(db, row.rule_id));
      for (const row of rows) replace(db, row.rule_id, row.version, null, version, now);
      return rows.length;
    })();
  }

  isWaiting(ref: EntryRef): boolean {
    const parsed = parseRuleRef(ref);
    if (parsed === null || (parsed.version !== null && parsed.version !== 1)) return false;
    return this.deps.open(parsed.scope).prepare("SELECT 1 FROM proposal_wait WHERE rule_id = ?").get(parsed.id) !== undefined;
  }

  async settle(ref: EntryRef, waited_hours: number): Promise<ProposalResult> {
    const parsed = parseRuleRef(ref);
    if (parsed === null || !this.isWaiting(ref)) return NOT_WAITING;
    const db = this.deps.open(parsed.scope);
    const row = this.waitingRow(db, parsed.id);
    if (row === undefined) return NOT_WAITING;
    // A rationale from an attachment goes to a person like a quote from one; the window shows only the quote (D414).
    const rationale = rationaleQuote(row.kind, row.details === null ? null : JSON.parse(row.details));
    const ownTextOnly = trustGroundsOf(this.deps.settleContext(parsed.scope).approval, parsed.scope).length > 0;
    // Read with the window, which shows the latest version: the verdict holds for that version only (§17.5, V7c).
    const judgedVersion = latestSourceVersion(db, row.source_id);
    const built: BuiltWindow =
      rationale !== null && quoteFromAttachment(db, row.source_id, rationale)
        ? { window: { from: "attachment" }, ownText: false }
        : (this.deps.window ?? supportWindow)(db, { sourceId: row.source_id, quote: row.quote, canRead: row.can_read === 1, ownTextOnly });
    // The window is built now, sent after the port's waits for a place and a retry: an erasure of the rule or its source
    // committed meanwhile stops it there (D471).
    const stillSendable = (): boolean => windowSendable(db, parsed.id, row.source_id);
    const verdict = await this.deps.judge.judge({ ...built.window, scope: parsed.scope, statement: row.statement, stillSendable });
    const effect = quoteSupportEffect(verdict, waited_hours);
    if (effect === "wait") return { outcome: "waiting", ref: ruleRef(parsed.id, 1) };
    // A version that came in while the judge ran was not what it saw (V7c security review, S4). Only a window of the own
    // text alone binds the statement to the operator's words: a `supported` on any other window frees the proposal from
    // `quote-support` through `effect` but reaches no ground, now or after a later switch (V7b security review, S6; D467).
    const supported = verdict.support === "supported" && built.ownText && latestSourceVersion(db, row.source_id) === judgedVersion;
    const afterCommit: (() => void)[] = [];
    const answer = db.transaction(() => {
      const result = this.decide(db, parsed.scope, parsed.id, effect === "person", supported, afterCommit);
      if (result.outcome !== "created" || result.status === "rejected" || !supported || judgedVersion === undefined) return result;
      const context = this.followContext(parsed.scope);
      recordSupported(db, { ruleId: parsed.id, ruleVersion: 1, sourceVersion: judgedVersion, at: context.now });
      // Trigger (b) of §17.5 under decision A, in a savepoint of its own: its failure keeps the judge's paid verdict and
      // the rest of the pass, as the follow-up of trigger (a) does in the runtime (V9 review R4). A failure that cost the
      // settle its transaction ends it (D482).
      answerError<unknown>(
        db,
        db.transaction(() => followPair(db, parsed.scope, parsed.id, context)),
        (error) => {
          context.log.error("trust-follow-up-failed", { scope: parsed.scope, name: error instanceof Error ? error.name : "unknown" });
        },
      );
      return this.settledAs(db, parsed.id, result);
    })();
    // As at intake: a halt is logged once the settle committed, never for one that rolled back.
    for (const log of afterCommit) log();
    return answer;
  }

  /** The answer after the follow-up: confirmed by a ground, or absorbed as evidence of another statement (V9 review R8). */
  private settledAs(db: Db, ruleId: string, result: ProposalResult): ProposalResult {
    const current = db.prepare("SELECT version, status FROM current_version WHERE rule_id = ?").get(ruleId) as { version: number; status: string } | undefined;
    if (current?.status === "confirmed") return { outcome: "created", ref: ruleRef(ruleId, current.version), status: "confirmed", exception: null };
    const absorbed = db
      .prepare(
        `SELECT p.by_rule_id AS head, h.version AS version, l.id AS link FROM proposal_replaced p
           JOIN current_version h ON h.rule_id = p.by_rule_id
           JOIN rule_version q ON q.rule_id = p.rule_id AND q.version = p.version
           JOIN link l ON l.from_ref = 'source/' || q.source_id AND l.to_ref = 'rule/' || p.by_rule_id AND l.type = 'corroborates' AND l.valid_to IS NULL
          WHERE p.rule_id = ? AND p.cause = 'corroborated'`,
      )
      .get(ruleId) as { head: string; version: number; link: string } | undefined;
    return absorbed === undefined ? result : { outcome: "corroborated", ref: ruleRef(absorbed.head, absorbed.version), link: absorbed.link };
  }

  /** Per scope, where the follow-up stands; {@link FIRST_MARK} after a start, so it reads every sighting once. */
  private readonly sightingMarks = new Map<string, SightingMark>();

  /** What the trust follow-up reads in a pass of the policy, with the writer that absorbs a corroborating proposal. */
  private followContext(scope: string): TrustRerunContext {
    return { ...this.deps.settleContext(scope), ...(this.deps.gate === undefined ? {} : { gate: this.deps.gate }), absorb: absorbCorroborating };
  }

  /**
   * Trigger (a) of the trust follow-up (architecture.md §17.5, V7c-2): the open proposals of sources sighted as sent since
   * the last pass are resolved with the ground again. The memory runtime runs it in every pass, after the waiting ones.
   */
  followSentSightings(scope: string): string[] {
    const db = this.deps.open(scope);
    const followed = followSentSightings(db, scope, this.followContext(scope), this.sightingMarks.get(scope) ?? FIRST_MARK);
    this.sightingMarks.set(scope, followed.mark);
    return followed.adopted;
  }

  /**
   * The retry of the addendum: every proposal of `scope` still waiting is settled again, with the hours
   * since it first waited, so after `JUDGE_RETRY_WINDOW_HOURS` a judge that never answered sends it to a
   * person. The integration runs this on a schedule.
   */
  async settleWaiting(scope: string): Promise<ProposalResult[]> {
    const db = this.deps.open(scope);
    const now = this.deps.settleContext(scope).now.getTime();
    const rows = db.prepare("SELECT rule_id, since FROM proposal_wait ORDER BY since, rule_id").all() as { rule_id: string; since: string }[];
    const results: ProposalResult[] = [];
    for (const row of rows) results.push(await this.settle(ruleRef(row.rule_id, 1), (now - Date.parse(row.since)) / 3_600_000));
    return results;
  }

  private waitingRow(db: Db, ruleId: string): (StoredRow & { can_read: number }) | undefined {
    return db
      .prepare(
        `SELECT c.*, w.can_read FROM proposal_wait w JOIN current_version c ON c.rule_id = w.rule_id
          WHERE w.rule_id = ? AND c.status = 'proposed' AND c.version = 1`,
      )
      .get(ruleId) as (StoredRow & { can_read: number }) | undefined;
  }

  /**
   * Classifies and resolves now, as intake would have; `held` adds the exception `quote-support`. A held proposal meets the
   * standing discard policy (D480, S4), as at intake, unless its grant had no `read`; a refusal or a halt keeps it stored
   * and held, the halt's warning goes to `afterCommit`.
   */
  private decide(db: Db, scope: string, ruleId: string, held: boolean, supported: boolean, afterCommit: (() => void)[]): ProposalResult {
    const row = this.waitingRow(db, ruleId);
    if (row === undefined) return NOT_WAITING;
    db.prepare("DELETE FROM proposal_wait WHERE rule_id = ?").run(ruleId);
    const context = this.deps.settleContext(scope);
    const request = requestOf(scope, row);
    const found = classify(db, request, { ruleId, now: context.now, search: context.search, approval: context.approval, ...(this.deps.gate === undefined ? {} : { gate: this.deps.gate }) });
    const raised = new Set<MandatoryException>(found.exceptions);
    if (held) raised.add("quote-support");
    const classification = { ...found, exceptions: MANDATORY_EXCEPTIONS.filter((e) => raised.has(e)) };
    // `effect` none also follows a judge that is off; only `supported` binds the statement to the quote (option A).
    const ground = groundOf(db, request, ruleId, classification, { approval: context.approval, feeders: context.feeders, supported });
    const resolution = resolveWithLimit(db, classification, scope, ruleId, { approval: context.approval, zone: context.search.zone, now: context.now, agentEmails: context.agentEmails, onLimit: () => undefined, onBrake: (brake) => {
      context.log.info("approval-brake", { scope, ...brake });
    }, ground });
    const classificationId = insertClassification(db, ruleId, 1, classification, resolution, context.now);
    const exception = reportedException(classification.exceptions);
    if (resolution.outcome === "review" || (resolution.mode === "manual" && resolution.trust === undefined)) {
      const reading = { ...context, ...(this.deps.gate === undefined ? {} : { gate: this.deps.gate }) };
      // As at intake: a grant without `read` must not learn that a statement saying the same stands (AM14 (d)).
      const rejected = row.can_read === 1 ? discardHeld(db, ruleId, scope, classification, reading, afterCommit) : null;
      return rejected === null ? { outcome: "created", ref: ruleRef(ruleId, 1), status: "proposed", exception } : { outcome: "created", ref: rejected, status: "rejected", exception: null };
    }
    const adopted = adopt(db, ruleId, { id: classificationId, ruleset: classification.ruleset, mode: resolution.mode }, { now: context.now, lexical: context.search.lexical, release: context.release });
    return { outcome: "created", ref: adopted, status: "confirmed", exception: null };
  }
}

const REMEDY: Readonly<Partial<Record<string, string>>> = {
  "secret-detected": "Remove the credentials from statement, quote and fields, then propose again.",
  "source-unknown": "Name a source a feeder stored.",
  "reference-unknown": "Name an existing entity, and in supersedes an entry of the same kind.",
  "validation-failed": "Correct the fields of the kind and propose again.",
};
