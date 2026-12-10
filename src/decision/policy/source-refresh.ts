import type { ReleaseLinks } from "../../domain/release-links.js";
import { effectivePolicy, type ApprovalConfig, type MandatoryException } from "../../config/approval.js";
import type { Db } from "../../db/connection.js";
import { reindexRule } from "../../db/fts.js";
import { reindexPassages } from "../../db/passages.js";
import { adoptionOf } from "../../domain/adoption.js";
import { ruleRef } from "../../domain/ids.js";
import type { ProposalRequest } from "../../domain/proposal-schemas.js";
import { requestOf as storedRequestOf, type StoredRow } from "../../domain/kinds/stored-request.js";
import type { ProposeContext } from "../../domain/proposals.js";
import { jamieWindows, quoteInWindow, quoteSpan, sourceQuoteSearch, type JamieWindow } from "../../domain/quote-check.js";
import { hasTombstone, readSourceVersion, type VersionSegment } from "../../domain/source-read.js";
import type { SourceChange, SourceRequest } from "../../domain/source-schemas.js";
import { recordSourceEvent, storeSource, type StoreSourceResult } from "../../domain/sources.js";
import { relinkSpeaker, type RelinkedLink } from "../../graph/links.js";
import type { Logger } from "../../log.js";
import { detectInjectionSignals } from "../../security/injection-signals.js";
import { adopt } from "./adopt.js";
import { classify, classifyAfterSourceChange, SourceReads, storedSender, withKeptExceptions, type Classification } from "./classify.js";
import { insertClassification, resolveWithLimit, type IntakeContext, type StandingCallDiscard } from "./intake.js";
import { NO_BRAKE_READ, NO_CONFLICT_READ, resolve, type Resolution } from "./resolve.js";
import { brakeOf } from "../../trust/sample.js";
import { RULESET } from "./ruleset.js";
import { findSecrets } from "./secrets.js";
import type { QualityGatePort } from "../../contracts/ports.js";

/**
 * What a new source version does to the rules resting on it (docs/feeders.md §13): deterministic by
 * the kind of change, the third entrance of the policy. The only writer of the `feeder-refresh@`
 * versions, so the transition `confirmed → proposed` happens only here.
 */

export interface RefreshContext {
  /** The caller's grant id, or `feeder:<id>` for a feeder. */
  feeder: string;
  now: Date;
  search: ProposeContext["search"];
  approval: ApprovalConfig | undefined;
  /** Process log: codes and ids only. */
  log: Logger;
  /** See `storeSource`: a changed repeat is a conflict, so no refresh can follow. */
  refuseNewVersion?: boolean;
  /** What an adoption of the refresh releases (`ReleaseLinks`), brought by the memory runtime. */
  release: ReleaseLinks | undefined;
  /** `access.agent_emails`, for the verdicts the sample brake reads (D458). */
  agentEmails: ReadonlySet<string>;
  /**
   * The standing discard policy's writer (D480, S4), handed in by `src/main.ts` through the memory runtime, with what its
   * reading of the heads needs (`PairReading`): the configured feeders and the nightly gate. Without it nothing changes.
   */
  discard?: StandingCallDiscard;
  feeders?: IntakeContext["feeders"];
  /** The nightly gate: step 3b classifies with it as intake does (a red one holds), and so does the discard's reading. */
  gate?: QualityGatePort;
}

export type RefreshAction = "none" | "terminal" | "speaker-updated" | "moved-to-review" | "reclassified" | "adopted" | "quote-lost" | "speaker-suspect" | "discarded";

/** One entry per written version, or per rule without a write. */
export interface RefreshedRule {
  ref: string;
  action: RefreshAction;
  links?: RelinkedLink[];
}

export interface SourceRefresh {
  source: string;
  version_before: number;
  version_after: number;
  changes: SourceChange[];
  rules: RefreshedRule[];
  /** Whether any `rule_version` row was written, so the caller records the write. */
  wroteVersions: boolean;
}

export type StoreAndRefreshResult =
  | (Omit<Extract<StoreSourceResult, { ok: true }>, "newVersion"> & {
      refresh: SourceRefresh | null;
      /** The passage index of the source changed (D403): the caller wakes the vector indexer. */
      passages: boolean;
    })
  | Extract<StoreSourceResult, { ok: false }>;

type CheckOutcome = "quote-found" | "quote-lost" | "speaker-updated" | "speaker-suspect";

/** A current version of any kind on the source; `details` and `reading` reach the classification (#404, row 4a). */
interface RuleRow extends StoredRow {
  status: "proposed" | "confirmed" | "superseded" | "rejected";
}

type Windows = (timestampS: number) => JamieWindow<VersionSegment> | null;

/** One new source version and what every rule step reads of it. */
interface Refresh {
  db: Db;
  scope: string;
  sourceId: string;
  kind: "mail" | "jamie" | "chat" | "notion";
  version: number;
  changes: readonly SourceChange[];
  before: readonly VersionSegment[];
  after: readonly VersionSegment[];
  /** Over the stored forms of the new version, read once for all its rules; not for a jamie source. */
  findQuote: (quote: string) => boolean;
  reads: SourceReads;
  /** The bounded windows of either version; a jamie rule reads nothing else of it. */
  windowsBefore: Windows;
  windowsAfter: Windows;
  owner: string;
  context: RefreshContext;
}

const CHANGED_BY_PREFIX = "feeder-refresh@";

function writeVersion(run: Refresh, row: RuleRow, fields: { status: "proposed" | "confirmed"; speaker: string | null; reason: string }): RuleRow {
  const next = row.version + 1;
  run.db
    .prepare(
      `INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link,
         said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason,
         changed_by, changed_at, details, reading)
       SELECT rule_id, ?, kind, statement, source_id, quote, timestamp_s, source_link, said_at, ?, relations,
         keywords, valid_from, NULL, expires_on, supersedes, NULL, ?, ?, ?, ?, details, reading
       FROM rule_version WHERE rule_id = ? AND version = ?`,
    )
    .run(next, fields.speaker, fields.status, fields.reason, `${CHANGED_BY_PREFIX}${run.owner}`, run.context.now.toISOString(), row.rule_id, row.version);
  return { ...row, version: next, status: fields.status, speaker: fields.speaker };
}

function recordCheck(run: Refresh, row: RuleRow, outcome: CheckOutcome): void {
  run.db
    .prepare(
      `INSERT INTO rule_source_check (rule_id, rule_version, source_id, source_version, outcome, at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(row.rule_id, row.version, row.source_id, run.version, outcome, run.context.now.toISOString());
}

/** The stored request with its details and reading, its source as this refresh reads it. */
function requestOf(run: Refresh, row: RuleRow): ProposalRequest {
  return { ...storedRequestOf(run.scope, row), source: proposalSource(run.kind, row) };
}

function timestampOf(row: RuleRow): number {
  if (row.timestamp_s === null) throw new Error(`jamie rule ${row.rule_id} has no timestamp`);
  return row.timestamp_s;
}

function proposalSource(kind: Refresh["kind"], row: RuleRow): ProposalRequest["source"] {
  const common = { id: row.source_id, quote: row.quote, link: row.source_link };
  if (kind === "jamie") return { kind, ...common, timestamp_s: timestampOf(row) };
  return { kind, ...common };
}

/** Step 1: the evidence is exactly the new version, whatever kind of change it is. */
function quoteInNewVersion(run: Refresh, row: RuleRow): boolean {
  return run.kind === "jamie" ? quoteInWindow(row.quote, run.windowsAfter(timestampOf(row))) : run.findQuote(row.quote);
}

/** The classification row of a demotion the steps decided themselves, with the sender of the stored source. */
function fixedClassification(
  run: Refresh,
  row: RuleRow,
  found: { exceptions: MandatoryException[]; patterns: string[]; detector: string[] },
): { classification: Classification; resolution: Resolution } {
  const { approval } = run.context;
  const classification: Classification = {
    ruleset: RULESET,
    classes: [],
    ...found,
    ...storedSender(run.db, requestOf(run, row), approval, run.reads),
    error: null,
  };
  return { classification, resolution: resolve(classification, effectivePolicy({ approval }, run.scope), false, null, NO_CONFLICT_READ, NO_BRAKE_READ) };
}

function demote(run: Refresh, row: RuleRow, reason: string, classification: Classification, resolution: Resolution): RuleRow {
  const next = writeVersion(run, row, { status: "proposed", speaker: row.speaker, reason });
  insertClassification(run.db, row.rule_id, next.version, classification, resolution, run.context.now);
  return next;
}

/** §13.3: a label the detector or the secret scan hits; its text is never written to the rule. */
function suspectLabel(label: string | null): { exceptions: MandatoryException[]; patterns: string[]; detector: string[] } | null {
  if (label === null) return null;
  const signals = detectInjectionSignals(label);
  if (signals.length > 0) return { exceptions: ["injection"], patterns: [], detector: [...new Set(signals.map((s) => `${s.id}@speaker`))] };
  return findSecrets([label]).length > 0 ? { exceptions: ["uncertain"], patterns: ["speaker-suspect"], detector: [] } : null;
}

/** §13.2: "said by" is the label of the first segment the quote touches, in the same window as the quote check. */
function labelAtQuote(run: Refresh, row: RuleRow, segments: readonly VersionSegment[], windows: Windows): { label: string | null } | null {
  const window = run.kind === "jamie" ? (windows(timestampOf(row))?.core ?? []) : segments;
  const span = quoteSpan(window, row.quote);
  if (span === null) return null;
  return { label: window.find((s) => s.n === span.first)?.speaker ?? null };
}

/** The label a clean or suspect step 2 acts on, or null when step 2 does not apply to this rule. */
function changedLabel(run: Refresh, row: RuleRow): { label: string | null } | null {
  if (run.kind === "mail" || !(run.changes.includes("speakers") || run.changes.includes("text"))) return null;
  const before = labelAtQuote(run, row, run.before, run.windowsBefore);
  const after = labelAtQuote(run, row, run.after, run.windowsAfter);
  if (before === null || after === null) return null;
  return before.label !== after.label && after.label !== row.speaker ? after : null;
}

function wasEverConfirmed(db: Db, ruleId: string): boolean {
  return db.prepare("SELECT 1 AS hit FROM rule_version WHERE rule_id = ? AND status = 'confirmed' LIMIT 1").get(ruleId) !== undefined;
}

function logClassifierError(run: Refresh, classification: Classification): void {
  if (classification.error !== null) run.context.log.error("classify-error", { name: classification.error });
}

/** Step 3a: the policy adopted it; a verdict other than `auto` takes it back. Reads no contradiction and no limit. */
function evaluateAdopted(run: Refresh, row: RuleRow, entries: RefreshedRule[]): RuleRow {
  const { approval } = run.context;
  const classification = classifyAfterSourceChange(run.db, requestOf(run, row), approval, run.reads);
  logClassifierError(run, classification);
  // No trust ground here: a refresh asks none, so a rule a ground adopted goes back to review unless mode or class
  // adopt it anyway, and then needs a person; the trust follow-up reads only proposals never confirmed (§17.5).
  const resolution = resolve(classification, effectivePolicy({ approval }, run.scope), false, null, NO_CONFLICT_READ, NO_BRAKE_READ);
  if (resolution.outcome === "auto") return row;
  const next = demote(run, row, "source-refresh:review", classification, resolution);
  entries.push({ ref: ruleRef(row.rule_id, next.version), action: "moved-to-review" });
  return next;
}

/**
 * The standing discard policy on a proposal step 3b held (D480, S4), with the classification and its kept exceptions, so a
 * proposal another exception held before does not read as `same`. Run after the source check, which only a current
 * `proposed` or `confirmed` version may carry; a refusal or a halt keeps it held.
 */
function discardAfterCheck(run: Refresh, row: RuleRow, classification: Classification, entries: RefreshedRule[]): void {
  const { discard, feeders, gate, now, search, approval, log } = run.context;
  if (discard === undefined) return;
  const reading = { now, search, approval, log, feeders: feeders ?? [], ...(gate === undefined ? {} : { gate }) };
  const outcome = discard(run.db, row.rule_id, classification, run.scope, reading, "refresh");
  if (outcome === null) return;
  if ("held" in outcome) {
    log.warn("standing-discard-held", { scope: run.scope, via: "refresh", [outcome.held]: 1 });
    return;
  }
  const version = run.db.prepare("SELECT version FROM current_version WHERE rule_id = ?").pluck().get(row.rule_id) as number;
  entries.push({ ref: ruleRef(row.rule_id, version), action: "discarded" });
}

/** Step 3b: a proposal never confirmed is classified like a new one, with the real limit. */
function evaluateOpenProposal(run: Refresh, row: RuleRow, speakerWritten: boolean, entries: RefreshedRule[], afterCheck: (() => void)[]): RuleRow {
  const { approval, now, search, log, gate } = run.context;
  const request = requestOf(run, row);
  if (!speakerWritten) {
    // resolve() never yields auto for mode manual, and nothing else would keep what a scan finds.
    const policy = effectivePolicy({ approval }, run.scope);
    if (policy.mode === "manual") return row;
    // Reads of the scope only add reasons: what stays in review without them is kept without searching the scope for each rule.
    const cheap = withKeptExceptions(run.db, row.rule_id, classifyAfterSourceChange(run.db, request, approval, run.reads, gate));
    logClassifierError(run, cheap);
    // The brake holds a proposal whatever the scope reads would add (row 4b), so it is asked here too.
    if (resolve(cheap, policy, false, null, NO_CONFLICT_READ, () => brakeOf(run.db, now, run.context.agentEmails).engaged).outcome !== "auto") return row;
  }
  // The nightly gate as at intake: a red one holds the proposal, and the standing discard reads it as another exception.
  const classification = withKeptExceptions(run.db, row.rule_id, classify(run.db, request, { ruleId: row.rule_id, now, search, approval, reads: run.reads, ...(gate === undefined ? {} : { gate }) }));
  logClassifierError(run, classification);
  const resolution = resolveWithLimit(run.db, classification, run.scope, row.rule_id, {
    approval,
    zone: search.zone,
    now,
    onLimit: (count) => {
      log.info("approval-daily-limit", { scope: run.scope, count });
    },
    onBrake: (brake) => {
      log.info("approval-brake", { scope: run.scope, ...brake });
    },
    ground: null,
    agentEmails: run.context.agentEmails,
  });
  if (resolution.outcome === "review") {
    if (speakerWritten) insertClassification(run.db, row.rule_id, row.version, classification, resolution, now);
    afterCheck.push(() => {
      discardAfterCheck(run, row, classification, entries);
    });
    return row;
  }
  // resolve() never yields auto for mode manual.
  if (resolution.mode === "manual") throw new Error("auto outcome without a mode");
  let proposed = row;
  if (!speakerWritten) {
    proposed = writeVersion(run, row, { status: "proposed", speaker: row.speaker, reason: "source-refresh:reclassify" });
    entries.push({ ref: ruleRef(row.rule_id, proposed.version), action: "reclassified" });
  }
  const id = insertClassification(run.db, row.rule_id, proposed.version, classification, resolution, now);
  const ref = adopt(run.db, row.rule_id, { id, ruleset: classification.ruleset, mode: resolution.mode }, { now, lexical: search.lexical, release: run.context.release });
  entries.push({ ref, action: "adopted" });
  return { ...proposed, version: proposed.version + 1, status: "confirmed" };
}

/** Step 3c: only a person decides it. A proposed version written by step 2 still gets its row. */
function keepForPerson(run: Refresh, row: RuleRow, speakerWritten: boolean): void {
  if (!speakerWritten || row.status !== "proposed") return;
  const { approval, now } = run.context;
  const classification: Classification = {
    ruleset: RULESET,
    classes: [],
    exceptions: [],
    patterns: [],
    detector: [],
    ...storedSender(run.db, requestOf(run, row), approval, run.reads),
    error: null,
  };
  const { mode } = effectivePolicy({ approval }, run.scope);
  insertClassification(run.db, row.rule_id, row.version, classification, { outcome: "review", reasons: ["review"], basis: "source-refresh:person-required", mode }, now);
}

function isAutoAdopted(run: Refresh, row: RuleRow): boolean {
  return adoptionOf(run.db, row, run.context.search.zone)?.kind === "auto";
}

function evaluate(run: Refresh, row: RuleRow, speakerWritten: boolean, entries: RefreshedRule[], afterCheck: (() => void)[]): RuleRow {
  if (row.status === "confirmed" && isAutoAdopted(run, row)) return evaluateAdopted(run, row, entries);
  if (row.status === "proposed" && !wasEverConfirmed(run.db, row.rule_id)) return evaluateOpenProposal(run, row, speakerWritten, entries, afterCheck);
  keepForPerson(run, row, speakerWritten);
  return row;
}

/** Steps 1 and 2 ended on this rule: a demotion if it counted, the check in any case. */
function endWith(
  run: Refresh,
  row: RuleRow,
  ending: { reason: string; outcome: "quote-lost" | "speaker-suspect"; found: { exceptions: MandatoryException[]; patterns: string[]; detector: string[] } },
): RuleRow {
  let last = row;
  if (row.status === "confirmed") {
    const { classification, resolution } = fixedClassification(run, row, ending.found);
    last = demote(run, row, ending.reason, classification, resolution);
  }
  recordCheck(run, last, ending.outcome);
  return last;
}

function recordUnresolved(run: Refresh, ruleId: string, links: readonly RelinkedLink[]): void {
  for (const link of links) {
    if (link.action !== "unresolved") continue;
    recordSourceEvent(run.db, { sourceId: run.sourceId, kind: "link-unresolved", actor: run.owner, ref: `rule/${ruleId}`, at: run.context.now });
  }
}

function refreshRule(run: Refresh, row: RuleRow): RefreshedRule[] {
  const entries: RefreshedRule[] = [];
  // Not only on `text`: a version that changes only the title must neither adopt a rule without its quote nor clear the warning.
  if (!quoteInNewVersion(run, row)) {
    const last = endWith(run, row, {
      reason: "source-refresh:quote-lost",
      outcome: "quote-lost",
      found: { exceptions: ["uncertain"], patterns: ["quote-lost"], detector: [] },
    });
    return [{ ref: ruleRef(row.rule_id, last.version), action: "quote-lost" }];
  }

  let current = row;
  const changed = changedLabel(run, row);
  if (changed !== null) {
    const suspect = suspectLabel(changed.label);
    if (suspect !== null) {
      const last = endWith(run, row, { reason: "source-refresh:speaker-suspect", outcome: "speaker-suspect", found: suspect });
      return [{ ref: ruleRef(row.rule_id, last.version), action: "speaker-suspect" }];
    }
    current = writeVersion(run, row, { status: row.status === "confirmed" ? "confirmed" : "proposed", speaker: changed.label, reason: "source-refresh:speaker" });
    const links = relinkSpeaker(
      { db: run.db, scope: run.scope, now: run.context.now },
      { ruleId: row.rule_id, from: row.speaker, to: changed.label, evidence: `source/${run.sourceId}@${String(run.version)}`, actor: run.owner },
    );
    recordUnresolved(run, row.rule_id, links);
    entries.push({ ref: ruleRef(row.rule_id, current.version), action: "speaker-updated", ...(links.length === 0 ? {} : { links }) });
  }

  const speakerWritten = current !== row;
  const afterCheck: (() => void)[] = [];
  const last = evaluate(run, current, speakerWritten, entries, afterCheck);
  recordCheck(run, last, speakerWritten ? "speaker-updated" : "quote-found");
  for (const step of afterCheck) step();
  return entries.length === 0 ? [{ ref: ruleRef(row.rule_id, last.version), action: "none" }] : entries;
}

/** A replaced proposal (D393) is passed over like a decided one: a new version would open it beside its successor. */
function isTerminal(db: Db, row: RuleRow): boolean {
  return (
    row.status === "rejected" ||
    row.status === "superseded" ||
    hasTombstone(db, `rule/${row.rule_id}`) ||
    db.prepare("SELECT 1 FROM proposal_replaced WHERE rule_id = ?").get(row.rule_id) !== undefined
  );
}

function refreshRules(db: Db, request: SourceRequest, version: number, changes: SourceChange[], context: RefreshContext): SourceRefresh {
  const sourceId = request.source.id;
  const after = readSourceVersion(db, sourceId, version);
  const before = readSourceVersion(db, sourceId, version - 1);
  if (after === undefined || before === undefined) throw new Error(`source ${sourceId} lacks version ${String(version)} or its predecessor`);
  const { kind } = request.source;
  const owner = db.prepare("SELECT feeder FROM source WHERE id = ?").get(sourceId) as { feeder: string };
  const windowsAfter = jamieWindows(kind === "jamie" ? after.segments : []);
  const windowsBefore = jamieWindows(kind === "jamie" ? before.segments : []);
  const reads = new SourceReads(db, sourceId, kind === "jamie" ? windowsAfter : undefined);
  const run: Refresh = { db, scope: request.scope, sourceId, kind, version, changes, before: before.segments, after: after.segments, findQuote: sourceQuoteSearch(db, sourceId, version, kind), reads, windowsBefore, windowsAfter, owner: owner.feeder, context };
  const rows = db
    .prepare("SELECT c.* FROM rule r JOIN current_version c ON c.rule_id = r.id WHERE c.source_id = ? ORDER BY r.seq")
    .all(sourceId) as RuleRow[];
  const rules: RefreshedRule[] = [];
  let written = 0;
  for (const row of rows) {
    if (isTerminal(db, row)) {
      rules.push({ ref: ruleRef(row.rule_id, row.version), action: "terminal" });
      continue;
    }
    const entries = refreshRule(run, row);
    rules.push(...entries);
    const newest = db.prepare("SELECT version FROM current_version WHERE rule_id = ?").get(row.rule_id) as { version: number };
    if (newest.version === row.version) continue;
    written += 1;
    reindexRule(db, row.rule_id, context.search.lexical);
  }
  context.log.info("source-refresh", { scope: request.scope, version, rules: rows.length, written });
  return { source: sourceId, version_before: version - 1, version_after: version, changes, rules, wroteVersions: written > 0 };
}

/**
 * `storeSource`, then for a new version of an own source §13.1 over every rule resting on it, in one
 * transaction: the single way a source reaches the store, for the route and for the feeder worker.
 */
export function storeAndRefresh(db: Db, request: SourceRequest, context: RefreshContext): StoreAndRefreshResult {
  return db.transaction((): StoreAndRefreshResult => {
    const stored = storeSource(db, request, { feeder: context.feeder, now: context.now, ...(context.refuseNewVersion === true ? { refuseNewVersion: true } : {}) });
    if (!stored.ok) return stored;
    const { newVersion, ...base } = stored;
    const created = stored.stored.created && !stored.foreignCopy;
    const rest = { ...base, passages: created && reindexPassages(db, stored.stored.id, context.search.lexical) };
    if (newVersion === null) return { ...rest, refresh: null };
    // Only heading paths moved (D402): every quote reads as before, so no rule is checked again.
    if (newVersion.every((change) => change === "headings")) {
      const version = stored.stored.version;
      return { ...rest, refresh: { source: stored.stored.id, version_before: version - 1, version_after: version, changes: newVersion, rules: [], wroteVersions: false } };
    }
    return { ...rest, refresh: refreshRules(db, request, stored.stored.version, newVersion, context) };
  })();
}
