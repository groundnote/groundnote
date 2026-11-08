import { quoteSupportEffect } from "../../contracts/extraction.js";
import type { EntryKind, EntryRef } from "../../contracts/kinds.js";
import type { EntryProposal, ProposalPort, ProposalResult, QualityGatePort, QuoteSupportPort, SupportWindow } from "../../contracts/ports.js";
import type { Db } from "../../db/connection.js";
import { adopt } from "../../decision/policy/adopt.js";
import { classify } from "../../decision/policy/classify.js";
import { fileScreened, insertClassification, intake, resolveWithLimit, screenProposal, type IntakeContext, type IntakeResult } from "../../decision/policy/intake.js";
import { MANDATORY_EXCEPTIONS, type MandatoryException } from "../../config/approval.js";
import { parseRuleRef, ruleRef } from "../ids.js";
import type { ProposalInput, ProposalRequest } from "../proposal-schemas.js";
import { quoteKey } from "../quote-check.js";
import { proposedOf } from "./details.js";
import { readStoredReading } from "./reading.js";
import { supportWindow, type WindowQuery } from "./support-window.js";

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
  /** The window of the stored source; a test may stand in for the source tables. */
  window?: (db: Db, query: WindowQuery) => SupportWindow;
}

const SOURCE_KINDS = ["jamie", "mail", "chat", "notion", "manual"] as const;
type SourceKind = (typeof SOURCE_KINDS)[number];

function sourceKindOf(id: string): SourceKind | null {
  const prefix = id.slice(0, id.indexOf(":"));
  return (SOURCE_KINDS as readonly string[]).includes(prefix) ? (prefix as SourceKind) : null;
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

interface StoredRow {
  rule_id: string;
  version: number;
  kind: EntryKind;
  statement: string;
  source_id: string;
  quote: string;
  timestamp_s: number | null;
  source_link: string | null;
  said_at: string;
  speaker: string | null;
  relations: string;
  keywords: string;
  valid_from: string;
  expires_on: string | null;
  supersedes: string | null;
  status: string;
  details: string | null;
  reading: string | null;
}

/** The stored proposal as a request again, for a classification after the judge answered. */
function requestOf(scope: string, row: StoredRow): ProposalRequest {
  const kind = sourceKindOf(row.source_id) ?? "manual";
  const stored = readStoredReading(row.reading);
  const reading =
    stored?.context === null || stored?.context === undefined || stored.questions === null
      ? null
      : { context: stored.context.value, questions: stored.questions.value, applies_when: stored.applies_when?.value ?? null };
  const head = {
    scope,
    kind: row.kind,
    statement: row.statement,
    said_at: row.said_at,
    speaker: row.speaker,
    relations: JSON.parse(row.relations) as ProposalRequest["relations"],
    keywords: JSON.parse(row.keywords) as string[],
    valid_from: row.valid_from,
    expires_on: row.expires_on,
    supersedes: row.supersedes,
    details: proposedOf(row.kind, row.details === null ? null : JSON.parse(row.details)),
    reading,
  };
  const source =
    kind === "manual"
      ? { kind, quote: row.quote, link: row.source_link }
      : kind === "jamie"
        ? { kind, id: row.source_id, quote: row.quote, timestamp_s: row.timestamp_s ?? 0, link: row.source_link }
        : { kind, id: row.source_id, quote: row.quote, link: row.source_link };
  return { ...head, source };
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

const NOT_WAITING: ProposalResult = { outcome: "refused", code: "not-waiting", remedy: "Only a waiting proposal can be settled." };

function refusedOf(result: Exclude<IntakeResult, { ok: true }>): ProposalResult {
  const code = result.refusal;
  return { outcome: "refused", code, remedy: ("remedy" in result ? result.remedy : undefined) ?? REMEDY[code] ?? "Correct the proposal and propose again." };
}

/**
 * `intake()` for an agent surface (`propose_rule`, `POST /v1/proposals`) inside its transaction, with the
 * hold of "Quote support": where `context.hold` is set the proposal is only stored and waits for
 * `settle`, like one that came through `propose`, so no surface adopts without a verdict. The answer keeps
 * the surface's shape (`adoption: review`). No duplicate key is written: a surface names possible
 * duplicates itself, and a key an agent wrote would answer the extractor's own proposal of that quote as a
 * `duplicate` of the agent's statement (D351). The caller kicks `settle` after the commit.
 */
export function intakeForSurface(db: Db, input: ProposalInput, context: IntakeContext, canRead: boolean): IntakeResult {
  const result = intake(db, input, context);
  if (!result.ok) return result;
  const ruleId = result.created.ref.replace(/^rule\//, "").replace(/@\d+$/, "");
  if (context.hold === true) db.prepare("INSERT INTO proposal_wait (rule_id, can_read, since) VALUES (?, ?, ?)").run(ruleId, canRead ? 1 : 0, context.now.toISOString());
  return result;
}

/** The current version of `ruleId` is an expired proposal (`expired_proposal`, migration 0030). */
function isExpired(db: Db, ruleId: string): boolean {
  return db.prepare("SELECT 1 FROM expired_proposal WHERE rule_id = ?").get(ruleId) !== undefined;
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
    const hold = this.deps.supportOn(proposal.scope);
    const context: IntakeContext = { ...this.deps.context(proposal), hold, ...(this.deps.gate === undefined ? {} : { gate: this.deps.gate }) };
    // The id the writer stores: a manual source is the caller's own `manual:<grant>`, whatever id it named.
    const sourceId = input.source.kind === "manual" ? `manual:${context.grantId}` : proposal.source.id;
    const key = [sourceId, quoteKey(proposal.source.quote), proposal.body.kind] as const;
    return db.transaction((): ProposalResult => {
      // Screened first: a duplicate answers from the store, so it must not show a source the caller may not see.
      const screened = screenProposal(db, input, context);
      if (!screened.ok) return refusedOf(screened);
      const known = db.prepare("SELECT rule_id FROM proposal_key WHERE source_id = ? AND quote_sha256 = ? AND kind = ?").pluck().get(...key) as string | undefined;
      // An expired proposal (D393) no longer answers for its quote: the new one takes the key over.
      if (known !== undefined && !isExpired(db, known)) {
        const version = db.prepare("SELECT max(version) FROM rule_version WHERE rule_id = ?").pluck().get(known) as number;
        return { outcome: "duplicate", ref: ruleRef(known, version) };
      }
      // Taking over the key of an expired proposal is the one filing the source limit lets past (D393).
      const result = fileScreened(db, screened.request, known === undefined ? context : { ...context, takesOverExpired: known });
      if (!result.ok) return refusedOf(result);
      const ruleId = result.created.ref.replace(/^rule\//, "").replace(/@\d+$/, "");
      db.prepare(
        "INSERT INTO proposal_key (source_id, quote_sha256, kind, rule_id) VALUES (?, ?, ?, ?) ON CONFLICT (source_id, quote_sha256, kind) DO UPDATE SET rule_id = excluded.rule_id",
      ).run(...key, ruleId);
      // The expired one is replaced, not only outranked: it counts, refreshes and decides no more (D393).
      if (known !== undefined) {
        const version = db.prepare("SELECT version FROM current_version WHERE rule_id = ?").pluck().get(known) as number;
        db.prepare("INSERT INTO proposal_replaced (rule_id, version, by_rule_id, replaced_at) VALUES (?, ?, ?, ?)").run(known, version, ruleId, context.now.toISOString());
      }
      if (hold) {
        const canRead = proposal.origin.by === "extraction" || proposal.origin.can_read;
        db.prepare("INSERT INTO proposal_wait (rule_id, can_read, since) VALUES (?, ?, ?)").run(ruleId, canRead ? 1 : 0, context.now.toISOString());
        return { outcome: "waiting", ref: ruleRef(ruleId, 1) };
      }
      return { outcome: "created", ref: result.created.ref, status: result.created.status, exception: storedException(db, ruleId, 1) };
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
    const window = (this.deps.window ?? supportWindow)(db, { sourceId: row.source_id, quote: row.quote, canRead: row.can_read === 1 });
    const verdict = await this.deps.judge.judge({ ...window, scope: parsed.scope, statement: row.statement });
    const effect = quoteSupportEffect(verdict, waited_hours);
    if (effect === "wait") return { outcome: "waiting", ref: ruleRef(parsed.id, 1) };
    return db.transaction(() => this.decide(db, parsed.scope, parsed.id, effect === "person"))();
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

  /** Classifies and resolves now, as intake would have; `held` adds the exception `quote-support`. */
  private decide(db: Db, scope: string, ruleId: string, held: boolean): ProposalResult {
    const row = this.waitingRow(db, ruleId);
    if (row === undefined) return NOT_WAITING;
    db.prepare("DELETE FROM proposal_wait WHERE rule_id = ?").run(ruleId);
    const context = this.deps.settleContext(scope);
    const request = requestOf(scope, row);
    const found = classify(db, request, { ruleId, now: context.now, search: context.search, approval: context.approval, ...(this.deps.gate === undefined ? {} : { gate: this.deps.gate }) });
    const raised = new Set<MandatoryException>(found.exceptions);
    if (held) raised.add("quote-support");
    const classification = { ...found, exceptions: MANDATORY_EXCEPTIONS.filter((e) => raised.has(e)) };
    const resolution = resolveWithLimit(db, classification, scope, { approval: context.approval, zone: context.search.zone, now: context.now, onLimit: () => undefined });
    const classificationId = insertClassification(db, ruleId, 1, classification, resolution, context.now);
    const exception = reportedException(classification.exceptions);
    if (resolution.outcome === "review" || resolution.mode === "manual") return { outcome: "created", ref: ruleRef(ruleId, 1), status: "proposed", exception };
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
