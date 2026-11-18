import type { Db } from "../db/connection.js";
import { ruleRef, sourceRef } from "../domain/ids.js";
import { tombstoneOf } from "../domain/redacted.js";
import type { AskerKind } from "../trust/asks.js";
import { basisOf, conflictsOf, trustOf, type HeadStatus } from "../trust/level.js";
import type { Trust } from "../trust/schemas.js";
import { usesOf } from "../trust/uses.js";

/*
 * What the approval pages read of `trust_ask` (architecture.md §17.6 "Approval channel", D445, E-008 V3a-2). Reads only;
 * the single writer stays `src/trust/asks.ts`.
 */

export type AskOutcome = "confirmed" | "rejected" | "dismissed" | "adopted";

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

/** Why nobody can decide the statement any more (S3 of V3a-1): the ask can only be dismissed. */
export type Undecidable = "redacted" | "superseded" | "rejected" | "replaced";

export interface OpenAskView extends AskView {
  current: { version: number; status: string; statement: string; quote: string; saidAt: string };
  /** Null where nothing stands to be read: a redacted or rejected statement. */
  trust: Trust | null;
  /** The mandatory exceptions of the newest classification up to the current version (approval-modes.md §5.4). */
  exceptions: string[];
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

function undecidableOf(db: Db, ruleId: string, current: CurrentRow): Undecidable | null {
  if (tombstoneOf(db, ruleRef(ruleId)) !== undefined || tombstoneOf(db, sourceRef(current.source_id)) !== undefined) return "redacted";
  if (current.status === "superseded") return "superseded";
  if (current.status === "rejected") return "rejected";
  const replaced = db.prepare("SELECT 1 FROM proposal_replaced WHERE rule_id = ?").get(ruleId);
  return replaced === undefined ? null : "replaced";
}

function exceptionsOf(db: Db, ruleId: string, version: number): string[] {
  const stored = db.prepare("SELECT exceptions FROM classification WHERE rule_id = ? AND version <= ? ORDER BY id DESC LIMIT 1").pluck().get(ruleId, version) as
    | string
    | undefined;
  return stored === undefined ? [] : (JSON.parse(stored) as string[]);
}

const HEAD_STATUSES: readonly string[] = ["confirmed", "proposed", "superseded"] satisfies HeadStatus[];

function isHead(status: string): status is HeadStatus {
  return HEAD_STATUSES.includes(status);
}

/** `trust` as a search reads it (§17.2), with the held conflicts named: the page shows what is held for a person. */
function trustOfHead(db: Db, ruleId: string, current: CurrentRow, undecidable: Undecidable | null): Trust | null {
  if (undecidable === "redacted" || !isHead(current.status)) return null;
  const row = { rule_id: ruleId, version: current.version, status: current.status };
  return trustOf(current.status, basisOf(db, row), conflictsOf(db, ruleId, "all"));
}

/**
 * The open asks of one scope file, most used first (`uses_7d`, §17.7), then oldest, then by id. An ask on a statement
 * nobody can decide any more stays listed with its cause, so a person can dismiss it (S3 of V3a-1).
 */
export function openAsks(db: Db, now: Date, zone: string): OpenAskView[] {
  const rows = db.prepare(`SELECT ${ASK_COLUMNS} FROM trust_ask WHERE closed_at IS NULL`).all() as AskRow[];
  const current = db.prepare("SELECT version, status, statement, quote, said_at, source_id FROM current_version WHERE rule_id = ?");
  const asks = rows.map((row): OpenAskView => {
    const head = current.get(row.rule_id) as CurrentRow;
    const undecidable = undecidableOf(db, row.rule_id, head);
    return {
      ...view(row),
      current: { version: head.version, status: head.status, statement: head.statement, quote: head.quote, saidAt: head.said_at },
      trust: trustOfHead(db, row.rule_id, head, undecidable),
      exceptions: exceptionsOf(db, row.rule_id, head.version),
      uses7d: usesOf(db, row.rule_id, now, zone),
      undecidable,
    };
  });
  return asks.sort((a, b) => b.uses7d - a.uses7d || a.askedAt.localeCompare(b.askedAt) || a.id - b.id);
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
