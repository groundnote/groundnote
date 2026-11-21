import type { Db } from "../db/connection.js";
import { ruleRef, sourceRef } from "../domain/ids.js";
import { scopeKeyedReader, type KeyedReader } from "../domain/keyed-opposites.js";
import { sourceKindOf } from "../domain/kinds/stored-request.js";
import { approvalUrl } from "../domain/proposals.js";
import { tombstoneOf } from "../domain/redacted.js";
import { basisOf, conflictsOf, exceptionsOf, heldFromDefaultView, trustOf, type HeadStatus } from "./level.js";
import { usesInScope, useWindowStart, type RuleUses } from "./uses.js";
import { brakeOf, openSampled, sampledSince, SAMPLE_BRAKE, MS_PER_DAY, type SampledRow } from "./sample.js";
import { WEEKLY_MAX, WeeklyList, type BrakeState, type SampleItem, type WeeklyItem } from "./weekly-schemas.js";
import { discardApplied } from "./discard.js";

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

/** Use pairs first, then distinct grants, then the oldest statement, then the ref (§17.7). */
function byUse(a: Candidate, b: Candidate): number {
  return b.uses.days - a.uses.days || b.uses.grants - a.uses.grants || a.row.said_at.localeCompare(b.row.said_at) || a.row.rule_id.localeCompare(b.row.rule_id);
}

/**
 * The used statements of one scope file that can be listed, in list order, read in one query (S1 of the V4 security
 * review): a proposal, or a confirmed head whose newest confirmation (as `basisOf` reads it) is not a person's, origin
 * `auto` or none, since a person's confirmation keeps it `confirmed` whatever opposes it (`trustOf`). Rejected and
 * superseded heads are not listed: asking and attesting answer `superseded` there. Held, redacted and conflict-free
 * heads are left out later, one by one, until the list is full.
 */
function candidatesOf(scope: string, db: Db, now: Date, zone: string): Candidate[] {
  const uses = usesInScope(db, now, zone);
  const rows = db
    .prepare(
      `SELECT c.rule_id, c.version, c.status, c.kind, c.statement, c.quote, c.said_at, c.source_id, s.link AS source_link,
              u.value ->> '$.days' AS days, u.value ->> '$.grants' AS grants
         FROM json_each(@uses) u JOIN current_version c ON c.rule_id = u.value ->> '$.id'
         LEFT JOIN current_source s ON s.id = c.source_id
        WHERE c.status = 'proposed'
           OR (c.status = 'confirmed' AND coalesce((SELECT d.origin FROM decision d
                 WHERE d.rule_id = c.rule_id AND d.kind IN ('confirm', 'review') AND coalesce(d.new_version, d.version) <= c.version
                 ORDER BY d.id DESC LIMIT 1), 'none') <> 'grant')
        ORDER BY days DESC, grants DESC, c.said_at, c.rule_id`,
    )
    .all({ uses: JSON.stringify([...uses].map(([id, counted]) => ({ id, ...counted }))) }) as (CurrentRow & RuleUses)[];
  return rows.map(({ days, grants, ...row }) => ({ scope, db, row, uses: { days, grants } }));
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

/** The sampled version as the person judges it: statement, quote and source of the version the policy confirmed. */
function sampleItemOf(scope: string, db: Db, sampled: SampledRow, keyed: KeyedReader, publicUrl: string): SampleItem | null {
  const row = db
    .prepare(
      `SELECT v.rule_id, v.version, c.status, v.kind, v.statement, v.quote, v.source_id, s.link AS source_link
         FROM rule_version v JOIN current_version c ON c.rule_id = v.rule_id LEFT JOIN current_source s ON s.id = v.source_id
        WHERE v.rule_id = ? AND v.version = ?`,
    )
    .get(sampled.rule_id, sampled.version) as (Omit<CurrentRow, "said_at"> & { status: string }) | undefined;
  if (row === undefined || tombstoneOf(db, ruleRef(row.rule_id)) !== undefined || tombstoneOf(db, sourceRef(row.source_id)) !== undefined) return null;
  const current = { ...row, version: sampled.version, status: row.status };
  const trust = trustOf(row.status as HeadStatus, basisOf(db, current), conflictsOf(db, row.rule_id, "default", keyed), exceptionsOf(db, current));
  return {
    ref: ruleRef(row.rule_id, sampled.version),
    scope,
    kind: row.kind,
    trust,
    statement: row.statement,
    quote: row.quote,
    source: { kind: sourceKindOf(row.source_id) ?? "manual", id: row.source_id, link: row.source_link },
    adopted_at: sampled.adopted_at,
    week: sampled.week,
    verdict: sampled.verdict,
    approval_url: approvalUrl(publicUrl, row.rule_id),
  };
}

/** At most this many sample items a call (`WeeklyList.sample`): 50 a sample, 20 scope files. */
const SAMPLE_MAX = 1000;

/**
 * Per scope file the items of its newest sample drawn in the brake window and every item still open, however old, so the
 * requests page lists what `doctor` counts on `approval-sample` (#409 R1); newest sample first. And the brake of each
 * (D458). Beyond {@link SAMPLE_MAX} the oldest open items are left out.
 */
function samplesOf(files: readonly { scope: string; db: Db }[], now: Date, publicUrl: string, agentEmails: ReadonlySet<string>): { sample: SampleItem[]; brakes: BrakeState[] } {
  const since = new Date(now.getTime() - SAMPLE_BRAKE.window_days * MS_PER_DAY);
  const sample: SampleItem[] = [];
  const brakes: BrakeState[] = [];
  for (const { scope, db } of files) {
    const recent = sampledSince(db, since, agentEmails);
    const newest = recent[0]?.week;
    const shown = recent.filter((row) => row.week === newest);
    const seen = new Set(shown.map((row) => `${row.week} ${row.rule_id}`));
    const rows = [...shown, ...openSampled(db, agentEmails).filter((row) => !seen.has(`${row.week} ${row.rule_id}`))];
    if (rows.length > 0) {
      const keyed = scopeKeyedReader(db);
      for (const sampled of rows) {
        const item = sampleItemOf(scope, db, sampled, keyed, publicUrl);
        if (item !== null) sample.push(item);
      }
    }
    const { engaged, judged, wrong, wrong_by_ground } = brakeOf(db, now, agentEmails);
    brakes.push({ scope, engaged, judged, wrong, wrong_by_ground });
  }
  return { sample: sample.slice(0, SAMPLE_MAX), brakes };
}

/**
 * The weekly list of §17.7 over the scope files given (one for the ops route, those of the grant's scope check for
 * `trust_weekly`): at most {@link WEEKLY_MAX} statements of level `unconfirmed` or `conflict` that were used in the
 * last seven zone days, most used first. A statement nobody used is not listed: the list orders what agents and people
 * rely on. Read only; counts never leave their scope file.
 */
export function weeklyList(files: readonly { scope: string; db: Db }[], now: Date, zone: string, publicUrl: string, agentEmails: ReadonlySet<string>): WeeklyList {
  // Read once per scope file, and only for a file that has a candidate (V2 S1).
  const keyed = new Map<string, KeyedReader>();
  const readerOf = ({ scope, db }: Candidate): KeyedReader => {
    const reader = keyed.get(scope) ?? scopeKeyedReader(db);
    keyed.set(scope, reader);
    return reader;
  };
  const candidates = files.flatMap(({ scope, db }) => candidatesOf(scope, db, now, zone)).sort(byUse);
  const items: WeeklyItem[] = [];
  for (const candidate of candidates) {
    if (items.length === WEEKLY_MAX) break;
    const item = itemOf(candidate, readerOf(candidate), publicUrl);
    if (item !== null) items.push(item);
  }
  const since = useWindowStart(now, zone);
  return WeeklyList.parse({
    since: since.toISOString(),
    until: now.toISOString(),
    scopes: files.map(({ scope }) => scope),
    items,
    ...samplesOf(files, now, publicUrl, agentEmails),
    discard_policies: files.flatMap(({ scope, db }) => discardApplied(db, since).map((policy) => ({ scope, ...policy }))),
  });
}
