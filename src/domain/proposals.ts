import { z } from "zod";
import type { Db } from "../db/connection.js";
import type { Right } from "../db/ops-store.js";
import { lexicalIndex, reindexRule } from "../db/fts.js";
import type { LexicalOptions } from "../search/lexical/options.js";
import { currentVersion } from "../search/rows.js";
import type { SearchSettings } from "../search/search.js";
import { ruleId, ruleRef, scopeOfRuleId, sourceRef } from "./ids.js";
import { DuplicateReport, reportDuplicates } from "./duplicates.js";
import { scopeKeyedReader } from "./keyed-opposites.js";
import { holdsNul } from "./nul.js";
import { nextSeq, RULE_NOT_REDACTED, tombstoneOf } from "./redacted.js";
import { VALUE_ORDER } from "./value-order.js";
import { checkQuote, diagnoseStoredQuote, QUOTE_REMEDY, type QuoteDiagnosis } from "./quote-check.js";
import type { ProposalInput, ProposalRequest } from "./proposal-schemas.js";
import { EntryKind, Instant, RuleId, RuleRef } from "./schemas.js";
import { parseProposedDetails, storedDetails, unknownEntities } from "./kinds/details.js";
import { storedReading } from "./kinds/reading.js";
import type { ReadingOrigin } from "../contracts/kinds.js";
import { conflictsOf, exceptionsOf, trustOf } from "../trust/level.js";
import { Trust } from "../trust/schemas.js";

/** Outward reasons of a classification (docs/approval-modes.md §5.5), in their order. */
export const Reason = z.enum([
  "payment",
  "external-sensitive",
  "contradiction",
  "review",
  "unchecked-quote",
  "uncertain",
  "mode",
  "daily-limit",
  "volume",
  "quality-gate",
  "quote-support",
  "one-off",
]);
export type Reason = z.infer<typeof Reason>;

/**
 * docs/approval-modes.md §6: `auto` names the confirmed version 2 (D87), `review` the proposal, `discarded` the rejected
 * version 2 the standing discard policy wrote at intake (§17.8, D480).
 */
export const ProposalCreated = z.object({
  ref: RuleRef,
  status: z.enum(["proposed", "confirmed", "rejected"]),
  adoption: z.enum(["auto", "review", "discarded"]),
  valid: z.boolean(),
  marking: z.string().nullable(),
  reasons: z.array(Reason),
  quote_check: z.object({ checked: z.boolean() }),
  possible_duplicates: z.array(DuplicateReport).max(3),
  approval_url: z.url(),
});
export type ProposalCreated = z.infer<typeof ProposalCreated>;

/** What `propose()` returns: the stored proposal before the policy resolved it. */
export type Proposed = Pick<ProposalCreated, "ref" | "quote_check" | "possible_duplicates" | "approval_url"> & {
  status: "proposed";
};

export const ProposalSummary = z.object({
  ref: RuleRef,
  kind: EntryKind,
  statement: z.string(),
  said_at: Instant,
  source: z.object({ kind: z.string(), id: z.string() }),
  supersedes: RuleId.nullable(),
  created_at: Instant,
  approval_url: z.url(),
  /** Outward reasons of its classification; null for a proposal filed before migration 0004. */
  reasons: z.array(Reason).nullable(),
  /** Always `unconfirmed` (§17.2): the model text marks every proposal of the list as a hint. */
  trust: Trust,
});
export type ProposalSummary = z.infer<typeof ProposalSummary>;

/** Expected refusals of section 6.3; nothing is stored for any of them. */
export type ProposalRefusal = "source-unknown" | "quote-not-found" | "reference-unknown" | "redacted" | "validation-failed" | "source-rule-limit";

/**
 * Open proposals one source may carry (D249): a new version of a source walks all of its rules in one
 * transaction, and a grant must not be able to grow that walk at will. Only `proposed` counts, so
 * confirmed and rejected rules free their place and a long meeting does not run into the limit.
 */
export const MAX_OPEN_PROPOSALS_PER_SOURCE = 100;

/** A refusal with what the caller can do next; only `quote-not-found` has a diagnosis. */
export interface Refused {
  ok: false;
  refusal: ProposalRefusal;
  remedy?: string;
  message?: string;
  diagnosis?: QuoteDiagnosis;
}

export type ProposeResult = { ok: true; ruleId: string; created: Proposed } | Refused;

export interface ProposeContext {
  /** Channel of the caller; written into `reason` as `"proposed via <channel>"`. */
  channel: "api" | "mcp";
  grantId: string;
  /** Rights of the caller's grant; without `read` no `possible_duplicates` refs are returned. */
  rights: readonly Right[];
  now: Date;
  publicUrl: string;
  search: SearchSettings;
  /** Who wrote the reading fields; a model, agent or extractor, unless a person proposes. */
  readingOrigin?: ReadingOrigin;
  /** The expired proposal of the same quote whose `proposal_key` this one takes over (D393). */
  takesOverExpired?: string;
  /** A never-confirmed extraction proposal of an older source version whose key this filing takes over (D410). */
  takesOverOutdated?: string;
}

/** `<public_url>/approval/rules/<id>`. */
export function approvalUrl(publicUrl: string, id: string): string {
  return `${publicUrl}/approval/rules/${id}`;
}

/** The source row a proposal points at; `manual:<grant-id>` is created on first use. */
function sourceId(db: Db, request: ProposalRequest, context: ProposeContext): string {
  const source = request.source;
  if (source.kind !== "manual") return source.id;
  const id = `manual:${context.grantId}`;
  db.prepare(
    `INSERT INTO source (id, kind, title, occurred_at, sender, thread, link, excerpt, fulltext_sha256, fetched_at, feeder)
     VALUES (?, 'manual', NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?) ON CONFLICT (id) DO NOTHING`,
  ).run(id, context.now.toISOString(), context.grantId);
  return id;
}

/** Which source version the proposal rests on; provenance reads it back (docs/feeders.md §6.4, §15). */
function recordProposedCheck(db: Db, id: string, sourceIdOfRule: string, at: string): void {
  db.prepare(
    `INSERT INTO rule_source_check (rule_id, rule_version, source_id, source_version, outcome, at)
     SELECT ?, 1, id, version, 'proposed', ? FROM current_source WHERE id = ?`,
  ).run(id, at, sourceIdOfRule);
}

/**
 * A confirmed rule of the scope, or an open proposal of the caller's own (D139). Another grant's
 * proposal gives the same refusal as an unknown id, so the answer tells nothing about it.
 */
/** The two kinds of phase 1, which hold no details and may replace each other. */
const TEXT_KINDS: ReadonlySet<string> = new Set(["rule", "note"]);

function canBeSuperseded(db: Db, id: string, scope: string, grantId: string, kind: string): boolean {
  if (scopeOfRuleId(id) !== scope) return false;
  const row = currentVersion(db, id);
  // A kind is superseded only by its own kind (docs/memory.md §3); rule and note trade places as before.
  if (row === undefined) return false;
  const sameFamily = row.kind === kind || (TEXT_KINDS.has(row.kind) && TEXT_KINDS.has(kind));
  if (!sameFamily) return false;
  if (row.status === "confirmed") return true;
  if (row.status !== "proposed") return false;
  const owner = db.prepare("SELECT created_by FROM rule WHERE id = ?").get(id) as { created_by: string } | undefined;
  return owner?.created_by === grantId;
}

interface StoredOrigin {
  kind: string;
  occurred_at: string | null;
  link: string | null;
}

const invalid = (message: string): Refused => ({ ok: false, refusal: "validation-failed", message });

/**
 * Fills what the stored source already knows (D134): the link, and `said_at` from the source's date
 * plus the second in the recording. A value the caller gave stays.
 */
export function completeProposal(db: Db, input: ProposalInput): { ok: true; request: ProposalRequest } | Refused {
  if (holdsNul(input)) return invalid("text must not contain a NUL character");
  if (input.expires_on !== null && input.expires_on !== undefined && input.expires_on < input.valid_from) return invalid("expires_on is before valid_from");
  const source = input.source;
  if (source.kind === "manual") {
    if (input.said_at === undefined) return invalid("said_at is required for a manual source");
    return { ok: true, request: { ...input, source, said_at: input.said_at } };
  }
  const stored = db.prepare("SELECT kind, occurred_at, link FROM current_source WHERE id = ?").get(source.id) as StoredOrigin | undefined;
  if (stored?.kind !== source.kind || stored.occurred_at === null) return { ok: false, refusal: "source-unknown" };
  const offset = source.kind === "jamie" ? source.timestamp_s * 1000 : 0;
  const said = input.said_at ?? new Date(Date.parse(stored.occurred_at) + offset).toISOString();
  // A jamie source always has its recording; null there means the same as leaving it out.
  const link = source.link === undefined || (source.kind === "jamie" && source.link === null) ? stored.link : source.link;
  return { ok: true, request: { ...input, said_at: said, source: { ...source, link } } };
}

/** Builds a missing index outside the intake's rollback, where a wrong quote would undo it on first use. */
export function prepareIndex(db: Db, lexical: LexicalOptions): void {
  lexicalIndex(db, lexical);
}

/**
 * Why a quote refuses a proposal, or null when the quote is right. The caller checks it last and
 * rolls back on a refusal: any step after it that can fail would answer "the quote is right" with
 * nothing stored, and so read a source for a grant without `read` (D133).
 */
export function quoteRefusal(db: Db, source: ProposalRequest["source"], rights: readonly string[]): Refused | null {
  if (source.kind === "manual") return null;
  const check = checkQuote(db, source);
  if (check === "found") return null;
  if (check === "source-unknown") return { ok: false, refusal: check };
  const diagnosis = diagnoseStoredQuote(db, source, rights.includes("read"));
  return { ok: false, refusal: "quote-not-found", diagnosis, remedy: QUOTE_REMEDY[diagnosis.cause] };
}

/**
 * Stops at one over the limit, so the count costs no more on a source that is far over it. Counts every current
 * `proposed` version, the expired ones too: expiry must not lift the bound on what one source can file
 * (docs/security/threat-model.md), and a new version of the source still walks all of them. A person finds the
 * expired ones on `/approval/expired`; `takesOverExpired` is the only filing let past, and it replaces the expired
 * one in the same transaction (`proposal_replaced`), which then counts no more and is no more walked, so the sum
 * stays at the limit.
 */
function openProposalsAt(db: Db, source: string): number {
  return db
    .prepare(
      `SELECT count(*) FROM (SELECT 1 FROM rule r JOIN current_version c ON c.rule_id = r.id
        WHERE c.source_id = ? AND c.status = 'proposed' AND ${RULE_NOT_REDACTED}
          AND NOT EXISTS (SELECT 1 FROM proposal_replaced x WHERE x.rule_id = r.id) LIMIT ?)`,
    )
    .pluck()
    .get(source, MAX_OPEN_PROPOSALS_PER_SOURCE + 1) as number;
}

/**
 * The one exception to the limit (D393): a new proposal of a quote whose proposal of that source expired takes its
 * key over. The key then names the new one, which is open, and the expired one is replaced (`proposal_replaced`), so
 * per quote and kind the source carries one counted proposal; a second filing of the quote is a `duplicate` until
 * the new one expires too. One already replaced lets nothing past: it counts no more, and a second replacement would
 * fail on the primary key of `proposal_replaced` (D410).
 */
function takesOverExpired(db: Db, ruleId: string | undefined, source: string): boolean {
  if (ruleId === undefined) return false;
  return (
    db
      .prepare(
        `SELECT 1 FROM expired_proposal x JOIN current_version c ON c.rule_id = x.rule_id AND c.version = x.version
          WHERE x.rule_id = ? AND c.source_id = ? AND NOT EXISTS (SELECT 1 FROM proposal_replaced p WHERE p.rule_id = x.rule_id)`,
      )
      .get(ruleId, source) !== undefined
  );
}

/**
 * The second filing let past the limit (D410): a quote extracted again from a newer own version takes over the key of
 * the outdated proposal, which is replaced in the same transaction, so the source still carries one proposal per quote.
 */
function takesOverOutdated(db: Db, ruleId: string | undefined, source: string): boolean {
  if (ruleId === undefined) return false;
  return (
    db
      .prepare("SELECT 1 FROM current_version c WHERE c.rule_id = ? AND c.source_id = ? AND c.status = 'proposed' AND NOT EXISTS (SELECT 1 FROM proposal_replaced x WHERE x.rule_id = c.rule_id)")
      .get(ruleId, source) !== undefined
  );
}

const SOURCE_RULE_LIMIT: Refused = {
  ok: false,
  refusal: "source-rule-limit",
  message: `This source already carries ${String(MAX_OPEN_PROPOSALS_PER_SOURCE)} open proposals.`,
  remedy: "Have a person confirm or reject the open proposals of this source (expired ones count too, see /approval/expired), then file this one again.",
};

/**
 * Files a proposal in an already admitted scope (section 6.3): `supersedes` names a confirmed rule,
 * then rule + version 1 `proposed` + FTS row in one transaction. The quote is not checked here, see
 * `quoteRefusal`, so the limit of a source answers alike for a right and a wrong quote (D133). The only
 * writer of `status = 'proposed'`. Callers log the access themselves.
 */
export function propose(db: Db, request: ProposalRequest, context: ProposeContext): ProposeResult {
  return db.transaction((): ProposeResult => {
    const source = request.source;
    // Before anything reads the source: a redacted excerpt would answer a misleading `quote-not-found` (docs/redaction.md 3.4).
    if (source.kind !== "manual" && tombstoneOf(db, sourceRef(source.id)) !== undefined) return { ok: false, refusal: "redacted" };
    if (request.supersedes !== null && tombstoneOf(db, ruleRef(request.supersedes)) !== undefined) return { ok: false, refusal: "redacted" };
    if (request.supersedes !== null && !canBeSuperseded(db, request.supersedes, request.scope, context.grantId, request.kind)) {
      return { ok: false, refusal: "reference-unknown" };
    }
    const checked = parseProposedDetails(request.kind, request.details ?? null);
    if (!checked.ok) return invalid(checked.message);
    if (unknownEntities(db, request.kind, checked.details).length > 0) return { ok: false, refusal: "reference-unknown" };
    const details = storedDetails(request.kind, checked.details);
    const reading = storedReading(request.reading ?? null, context.readingOrigin ?? "extractor");
    // A manual source has no quote to probe and no new version that would walk its rules.
    if (source.kind !== "manual" && !takesOverExpired(db, context.takesOverExpired, source.id) && !takesOverOutdated(db, context.takesOverOutdated, source.id) && openProposalsAt(db, source.id) >= MAX_OPEN_PROPOSALS_PER_SOURCE) {
      return SOURCE_RULE_LIMIT;
    }
    const seq = nextSeq(db, "rule");
    const id = ruleId(request.scope, seq);
    const at = context.now.toISOString();
    db.prepare("INSERT INTO rule (seq, id, created_at, created_by) VALUES (?, ?, ?, ?)").run(seq, id, at, context.grantId);
    db.prepare(
      `INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link,
         said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason,
         changed_by, changed_at, details, reading)
       VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, 'proposed', ?, ?, ?, ?, ?)`,
    ).run(
      id,
      request.kind,
      request.statement,
      sourceId(db, request, context),
      source.quote,
      source.kind === "jamie" ? source.timestamp_s : null,
      source.link,
      request.said_at,
      request.speaker,
      JSON.stringify(request.relations),
      JSON.stringify(request.keywords),
      request.valid_from,
      request.expires_on ?? null,
      request.supersedes,
      `proposed via ${context.channel}`,
      context.grantId,
      at,
      details === null ? null : JSON.stringify(details),
      reading === null ? null : JSON.stringify(reading),
    );
    if (source.kind !== "manual") recordProposedCheck(db, id, source.id, at);
    reindexRule(db, id, context.search.lexical);
    return {
      ok: true,
      ruleId: id,
      created: {
        ref: ruleRef(id, 1),
        status: "proposed",
        quote_check: { checked: source.kind !== "manual" },
        possible_duplicates: context.rights.includes("read") ? reportDuplicates(db, request, id, sourceId(db, request, context), context) : [],
        approval_url: approvalUrl(context.publicUrl, id),
      },
    };
  })();
}

interface ProposalRow {
  rule_id: string;
  version: number;
  kind: EntryKind;
  statement: string;
  said_at: string;
  source_id: string;
  supersedes: string | null;
  created_at: string;
  reasons: string | null;
}

/** Open proposals of a scope (current status `proposed`, not expired), in the order by value (D395). */
export function listProposals(db: Db, publicUrl: string): ProposalSummary[] {
  const rows = db
    .prepare(
      `SELECT c.rule_id, c.version, c.kind, c.statement, c.said_at, c.source_id, c.supersedes, r.created_at, k.reasons
       FROM rule r JOIN open_proposal c ON c.rule_id = r.id
       LEFT JOIN classification k ON k.rule_id = c.rule_id AND k.version = 1
       WHERE ${RULE_NOT_REDACTED} ORDER BY ${VALUE_ORDER}`,
    )
    .all() as ProposalRow[];
  // one read of the keyed statements for every proposal, not one scan per proposal (S1); the list shows held ones
  const keyed = scopeKeyedReader(db);
  return rows.map((row) => ({
    ref: ruleRef(row.rule_id, row.version),
    kind: row.kind,
    statement: row.statement,
    said_at: row.said_at,
    source: { kind: row.source_id.slice(0, row.source_id.indexOf(":")), id: row.source_id },
    supersedes: row.supersedes,
    created_at: row.created_at,
    approval_url: approvalUrl(publicUrl, row.rule_id),
    reasons: row.reasons === null ? null : z.array(Reason).parse(JSON.parse(row.reasons)),
    trust: trustOf("proposed", null, conflictsOf(db, row.rule_id, "all", keyed), exceptionsOf(db, { ...row, status: "proposed" })),
  }));
}
