import type { Db } from "../db/connection.js";
import { ruleRef, sourceRef } from "../domain/ids.js";
import { scopeKeyedReader, type KeyedReader } from "../domain/keyed-opposites.js";
import { sourceKindOf } from "../domain/kinds/stored-request.js";
import { approvalUrl } from "../domain/proposals.js";
import { tombstoneOf } from "../domain/redacted.js";
import { basisOf, conflictsOf, exceptionsOf, heldFromDefaultView, trustOf, type HeadStatus } from "./level.js";
import { usesInScope, useWindowStart, type RuleUses } from "./uses.js";
import { WEEKLY_MAX, WeeklyList, type WeeklyItem } from "./weekly-schemas.js";

interface CurrentRow {
  rule_id: string;
  version: number;
  status: string;
  kind: WeeklyItem["kind"];
  statement: string;
  quote: string;
  said_at: string;
  source_id: string;
  source_link: string | null;
}

interface Candidate {
  scope: string;
  db: Db;
  row: CurrentRow;
  uses: RuleUses;
}

const LISTED_STATUSES: readonly string[] = ["confirmed", "proposed"] satisfies HeadStatus[];

/** Use pairs first, then distinct grants, then the oldest statement, then the ref (§17.7). */
function byUse(a: Candidate, b: Candidate): number {
  return b.uses.days - a.uses.days || b.uses.grants - a.uses.grants || a.row.said_at.localeCompare(b.row.said_at) || a.row.rule_id.localeCompare(b.row.rule_id);
}

/** The used statements of one scope file with their current version, as candidates of the list. */
function candidatesOf(scope: string, db: Db, now: Date, zone: string): Candidate[] {
  const uses = usesInScope(db, now, zone);
  const current = db.prepare(
    `SELECT c.rule_id, c.version, c.status, c.kind, c.statement, c.quote, c.said_at, c.source_id, s.link AS source_link
       FROM current_version c LEFT JOIN current_source s ON s.id = c.source_id WHERE c.rule_id = ?`,
  );
  return [...uses].flatMap(([id, counted]) => {
    const row = current.get(id) as CurrentRow | undefined;
    return row === undefined || !LISTED_STATUSES.includes(row.status) ? [] : [{ scope, db, row, uses: counted }];
  });
}

/**
 * The item of a candidate, or null when the list leaves it out: a redacted statement or source, a proposal the default
 * view holds for a person (it is read on the approval page with its exceptions), and a head a person or the policy
 * confirmed without an open conflict. Conflicts are read in view `default`, so no ref names a held proposal.
 */
function itemOf(candidate: Candidate, keyed: KeyedReader, publicUrl: string): WeeklyItem | null {
  const { db, row, scope } = candidate;
  if (tombstoneOf(db, ruleRef(row.rule_id)) !== undefined || tombstoneOf(db, sourceRef(row.source_id)) !== undefined) return null;
  if (row.status === "proposed" && heldFromDefaultView(db, row.rule_id, row.version)) return null;
  const status = row.status as HeadStatus;
  const trust = trustOf(status, basisOf(db, row), conflictsOf(db, row.rule_id, "default", keyed), exceptionsOf(db, row));
  if (trust.level === "confirmed") return null;
  const ask = db.prepare("SELECT max(asked_at) AS asked_at, coalesce(max(closed_at IS NULL), 0) AS open FROM trust_ask WHERE rule_id = ?").get(row.rule_id) as {
    asked_at: string | null;
    open: number;
  };
  return {
    ref: ruleRef(row.rule_id, row.version),
    scope,
    kind: row.kind,
    trust,
    statement: row.statement,
    quote: row.quote,
    source: { kind: sourceKindOf(row.source_id) ?? "manual", id: row.source_id, link: row.source_link },
    date: row.said_at,
    uses: candidate.uses,
    ask: { open: ask.open === 1, asked_at: ask.asked_at },
    approval_url: approvalUrl(publicUrl, row.rule_id),
  };
}

/**
 * The weekly list of §17.7 over the scope files given (one for the ops route, those of the grant's scope check for
 * `trust_weekly`): at most {@link WEEKLY_MAX} statements of level `unconfirmed` or `conflict` that were used in the
 * last seven zone days, most used first. A statement nobody used is not listed: the list orders what agents and people
 * rely on. Read only; counts never leave their scope file.
 */
export function weeklyList(files: readonly { scope: string; db: Db }[], now: Date, zone: string, publicUrl: string): WeeklyList {
  const keyed = new Map(files.map(({ scope, db }) => [scope, scopeKeyedReader(db)]));
  const candidates = files.flatMap(({ scope, db }) => candidatesOf(scope, db, now, zone)).sort(byUse);
  const items: WeeklyItem[] = [];
  for (const candidate of candidates) {
    if (items.length === WEEKLY_MAX) break;
    const reader = keyed.get(candidate.scope);
    if (reader === undefined) throw new Error("scope file without its keyed reader");
    const item = itemOf(candidate, reader, publicUrl);
    if (item !== null) items.push(item);
  }
  return WeeklyList.parse({
    since: useWindowStart(now, zone).toISOString(),
    until: now.toISOString(),
    scopes: files.map(({ scope }) => scope),
    items,
  });
}
