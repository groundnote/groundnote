import { MANDATORY_EXCEPTIONS, trustGroundsOf, type ApprovalConfig, type MandatoryException } from "../config/approval.js";
import type { Db } from "../db/connection.js";
import { namesPayment } from "../decision/policy/unseen-payment.js";
import { followable, statementSources, twoSourcesNow, type PairReading, type StatementSources } from "../decision/policy/trust-refresh.js";
import { latestSourceVersion } from "../domain/source-read.js";
import { dismissedByPerson, operatorSelf } from "../trust/grounds.js";
import { supportedAt } from "../trust/supported.js";
import { scopeKeyedReader, type KeyedReader } from "../domain/keyed-opposites.js";
import type { AskerKind, AskOutcome } from "../trust/asks.js";
import { answerabilityOf, answerReading, type AnswerReading, type Answerability } from "../trust/answerable.js";
import { basisOf, conflictsOf, exceptionsOf as shownExceptionsOf, storedExceptions, trustOf, type HeadStatus } from "../trust/level.js";
import type { Trust } from "../trust/schemas.js";
import { DECIDABLE_ASK, undecidableOf, type Undecidable } from "../trust/undecidable.js";
import { usesOfRules } from "../trust/uses.js";

/*
 * What the approval pages read of `trust_ask` (architecture.md §17.6 "Approval channel", D445, E-008 V3a-2). Reads only;
 * the single writer stays `src/trust/asks.ts`.
 */

export interface AskView {
  id: number;
  ruleId: string;
  /** The version the asker read. */
  version: number;
  askedBy: string;
  askerKind: AskerKind;
  /** Foreign text; the view neutralizes and frames it. */
  reason: string;
  askedAt: string;
  closedAt: string | null;
  closedBy: string | null;
  outcome: AskOutcome | null;
}

export interface OpenAskView extends AskView {
  current: { version: number; status: string; statement: string; quote: string; saidAt: string; sourceLink: string | null };
  /** Null where nothing stands to be read: a redacted or rejected statement. */
  trust: Trust | null;
  /** The mandatory exceptions of the newest classification up to the current version (approval-modes.md §5.4). */
  exceptions: string[];
  /** Why each enabled trust ground fails now, asked at reading (§17.3, §17.4, V8b, V9b); empty where none is enabled or one holds. */
  bases: string[];
  /** The ground carries it now: the follow-up adopts it on its next run that reads it. */
  holds: boolean;
  /** Where the ground `two-sources` holds by the operator's partner: the statement it confirms, keeping this one as its evidence. */
  confirms: string | null;
  uses7d: number;
  undecidable: Undecidable | null;
}

interface AskRow {
  id: number;
  rule_id: string;
  version: number;
  asked_by: string;
  reason: string;
  asked_at: string;
  closed_at: string | null;
  closed_by: string | null;
  outcome: AskOutcome | null;
}

interface CurrentRow {
  version: number;
  status: string;
  statement: string;
  quote: string;
  said_at: string;
  source_id: string;
  source_link: string | null;
}

const ASK_COLUMNS = "id, rule_id, version, asked_by, reason, asked_at, closed_at, closed_by, outcome";

function view(row: AskRow): AskView {
  return {
    id: row.id,
    ruleId: row.rule_id,
    version: row.version,
    askedBy: row.asked_by,
    askerKind: row.asked_by.startsWith("person:") ? "person" : "agent",
    reason: row.reason,
    askedAt: row.asked_at,
    closedAt: row.closed_at,
    closedBy: row.closed_by,
    outcome: row.outcome,
  };
}

function isMandatory(exception: string): exception is MandatoryException {
  return (MANDATORY_EXCEPTIONS as readonly string[]).includes(exception);
}

type GroundsNow = Pick<OpenAskView, "bases" | "holds" | "confirms">;

const NO_GROUND: GroundsNow = { bases: [], holds: false, confirms: null };

/**
 * Why no trust ground carries the proposal now (architecture.md §17.6, V8b, coordinator 2026-11-19 option b): the grounds
 * asked again at reading, with the judge's kept `supported` of the source's current version, so a sighting or a
 * dismissal after intake shows at once. Nothing for a scope without a ground, a statement no longer proposed, or one
 * nobody can decide; `holds` when the ground carries it and the follow-up adopts it on its next run that reads it.
 */
function groundsNow(db: Db, scope: string, ruleId: string, head: CurrentRow, exceptions: readonly string[], context: { trust: PairReading; keyed: KeyedReader; statements: () => StatementSources }): GroundsNow {
  const { trust, keyed, statements } = context;
  const grounds = trustGroundsOf(trust.approval, scope);
  // Only what the follow-up would read: an expired, waiting, replacing or decided proposal is never adopted by it.
  if (grounds.length === 0 || !followable(db, ruleId)) return NO_GROUND;
  if (dismissedByPerson(db, ruleId)) return { bases: ["ask-dismissed"], holds: false, confirms: null };
  const bases: string[] = [];
  if (grounds.includes("operator-self")) {
    const sourceVersion = latestSourceVersion(db, head.source_id);
    const supported = sourceVersion !== undefined && supportedAt(db, ruleId, head.version, sourceVersion);
    const verdict = operatorSelf(db, { scope, ruleId, source: { id: head.source_id, quote: head.quote }, exceptions: exceptions.filter(isMandatory), supported }, trust, keyed);
    if (verdict.holds) return { bases: [], holds: true, confirms: null };
    bases.push(verdict.basis);
  }
  // The pair as the follow-up reads it (V9b); it may confirm the operator's partner and keep this one as its evidence.
  const pair = grounds.includes("two-sources") ? twoSourcesNow(db, scope, ruleId, trust, statements()) : null;
  if (pair?.holds === true) return { bases: [], holds: true, confirms: pair.confirms === ruleId ? null : pair.confirms };
  if (pair !== null) bases.push(pair.basis);
  return { bases, holds: false, confirms: null };
}

const HEAD_STATUSES: readonly string[] = ["confirmed", "proposed", "superseded"] satisfies HeadStatus[];

function isHead(status: string): status is HeadStatus {
  return HEAD_STATUSES.includes(status);
}

/** `trust` as a search reads it (§17.2), with the held conflicts named: the page shows what is held for a person. */
function trustOfHead(db: Db, ruleId: string, current: CurrentRow, undecidable: Undecidable | null, keyed: KeyedReader): Trust | null {
  if (undecidable?.cause === "redacted" || !isHead(current.status)) return null;
  const row = { rule_id: ruleId, version: current.version, status: current.status };
  return trustOf(current.status, basisOf(db, row), conflictsOf(db, ruleId, "all", keyed), shownExceptionsOf(db, row));
}

/** What the page reads of the instance to ask both grounds (§17.3, §17.4); `now` comes with the page. */
export type AskReading = Omit<PairReading, "now">;

/**
 * The open asks of one scope file, most used first (`uses_7d`, §17.7), then oldest, then by id. An ask on a statement
 * nobody can decide any more stays listed with its cause, so a person can dismiss it (S3 of V3a-1). One read of the
 * keyed statements, one of `search_log` and one of the statement keys of the open proposals serve the whole page (V2 S1,
 * V9b): at most `ASK_SCOPE_OPEN` asks a person can still decide, and the others until somebody dismisses them (D500).
 */
export function openAsks(db: Db, scope: string, now: Date, zone: string, trust: AskReading): OpenAskView[] {
  const rows = db.prepare(`SELECT ${ASK_COLUMNS} FROM trust_ask WHERE closed_at IS NULL`).all() as AskRow[];
  const current = db.prepare(
    "SELECT c.version, c.status, c.statement, c.quote, c.said_at, c.source_id, s.link AS source_link FROM current_version c LEFT JOIN current_source s ON s.id = c.source_id WHERE c.rule_id = ?",
  );
  const keyed = scopeKeyedReader(db);
  const uses = usesOfRules(db, rows.map((row) => row.rule_id), now, zone);
  // One read of the statement keys for the whole page, and only when an ask reaches the pair (V9b).
  let read: StatementSources | undefined;
  const statements = (): StatementSources => (read ??= statementSources(db, scope));
  const asks = rows.map((row): OpenAskView => {
    const head = current.get(row.rule_id) as CurrentRow;
    const undecidable = undecidableOf(db, row.rule_id);
    const exceptions = storedExceptions(db, row.rule_id, head.version) ?? [];
    return {
      ...view(row),
      current: {
        version: head.version,
        status: head.status,
        statement: head.statement,
        quote: head.quote,
        saidAt: head.said_at,
        // Like the rule page, which shows only the tombstone: an erased rule or source leads nowhere outside.
        sourceLink: undecidable?.cause === "redacted" ? null : head.source_link,
      },
      trust: trustOfHead(db, row.rule_id, head, undecidable, keyed),
      exceptions,
      ...(undecidable === null ? groundsNow(db, scope, row.rule_id, head, exceptions, { trust: { ...trust, now }, keyed, statements }) : NO_GROUND),
      uses7d: uses.get(row.rule_id) ?? 0,
      undecidable,
    };
  });
  return asks.sort((a, b) => b.uses7d - a.uses7d || a.askedAt.localeCompare(b.askedAt) || a.id - b.id);
}

/** An open ask as a front end reads it (architecture.md §17.6a). */
export interface RecentAsk extends Answerability {
  id: number;
  ruleId: string;
  /** The current version of the statement, not the one the asker read. */
  version: number;
  reason: string;
  askedAt: string;
  statement: string;
  quote: string;
  saidAt: string;
  source: { kind: string; title: string | null; sender: string | null; link: string | null };
}

interface RecentRow {
  id: number;
  rule_id: string;
  version: number;
  reason: string;
  asked_at: string;
  statement: string;
  quote: string;
  said_at: string;
  kind: string;
  title: string | null;
  sender: string | null;
  link: string | null;
}

interface Instance {
  zone: string;
  approval?: ApprovalConfig | undefined;
  graph: { relation_kinds: readonly string[] };
}

/** What the rule for a front end reads, for the list and for the answer alike. */
export function frontEndReading(db: Db, instance: Instance, keyed?: KeyedReader): AnswerReading {
  return answerReading(db, { zone: instance.zone, relationKinds: instance.graph.relation_kinds, namesPayment: (unseen, seen) => namesPayment(unseen, seen, instance.approval) }, keyed);
}

/**
 * The newest open asks a person can still decide, at most `limit`, and whether there are more. Not {@link openAsks}: that
 * one asks the trust grounds, the pairs and the uses of every open ask for the page, which none of these fields needs.
 */
export function recentAsks(db: Db, limit: number, instance: Instance): { asks: RecentAsk[]; more: boolean } {
  const rows = db
    .prepare(
      `SELECT a.id, a.rule_id, a.reason, a.asked_at, c.version, c.statement, c.quote, c.said_at, s.kind, s.title, s.sender, s.link
         FROM trust_ask a ${DECIDABLE_ASK} JOIN current_source s ON s.id = c.source_id
        WHERE a.closed_at IS NULL ORDER BY a.asked_at DESC, a.id DESC LIMIT ?`,
    )
    .all(limit + 1) as RecentRow[];
  if (rows.length === 0) return { asks: [], more: false };
  const reading = frontEndReading(db, instance, scopeKeyedReader(db));
  const asks = rows.slice(0, limit).map((row): RecentAsk => ({
    id: row.id,
    ruleId: row.rule_id,
    version: row.version,
    reason: row.reason,
    askedAt: row.asked_at,
    statement: row.statement,
    quote: row.quote,
    saidAt: row.said_at,
    source: { kind: row.kind, title: row.title, sender: row.sender, link: row.link },
    ...answerabilityOf(db, row.rule_id, row.version, reading),
  }));
  return { asks, more: rows.length > limit };
}

/** Every ask of one rule, open and closed, oldest first: the block "Asked by agents" of the rule page. */
export function asksOfRule(db: Db, ruleId: string): AskView[] {
  return (db.prepare(`SELECT ${ASK_COLUMNS} FROM trust_ask WHERE rule_id = ? ORDER BY id`).all(ruleId) as AskRow[]).map(view);
}

/** The count of open asks of one scope file, for `GET /approval`. */
export function openAskCount(db: Db): number {
  return db.prepare("SELECT count(*) FROM trust_ask WHERE closed_at IS NULL").pluck().get() as number;
}

/** One ask of this scope file by id; undefined when the file has none with it (an id of another scope file is unknown here). */
export function askById(db: Db, id: number): AskView | undefined {
  const row = db.prepare(`SELECT ${ASK_COLUMNS} FROM trust_ask WHERE id = ?`).get(id) as AskRow | undefined;
  return row === undefined ? undefined : view(row);
}
