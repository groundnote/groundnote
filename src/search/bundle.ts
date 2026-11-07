import type { Db } from "../db/connection.js";
import { adoptionOf } from "../domain/adoption.js";
import { REDACTED_TEXT } from "../db/redaction-columns.js";
import { attachmentRef, ruleRef, sourceRef } from "../domain/ids.js";
import { isRedacted, markOf, redactedRead, tombstoneOf } from "../domain/redacted.js";
import type { Redacted } from "../domain/schemas.js";
import { ageDays, daysBetween, formatOffset } from "../domain/time.js";
import { entityRef } from "../graph/ids.js";
import { pathOf } from "../graph/read.js";
import { EXCERPT_CHARS } from "./excerpt.js";
import { isVisible, relationsOf, sharesRelation, targetDay, type Visibility } from "./filter.js";
import {
  contradictingRules,
  linkedEntities,
  rulesLinkedTo,
  selfAndAncestors,
  type CountedLink,
  type GraphView,
} from "./graph-links.js";
import { buildLine } from "./line.js";
import { currentVersion, type VersionRow } from "./rows.js";
import type { Bundle, Entry, Group, Head, HeadEntity } from "./schemas.js";

export const GROUP_ENTRIES = 5;
/** At most this many entities in `head.entities` (docs/graph.md §11). */
export const HEAD_ENTITIES = 10;
export { EXCERPT_CHARS };
const ELLIPSIS = "…";
const RECHECK = "still valid?";

export interface BundleContext {
  scope: string;
  zone: string;
  now: Date;
  recheckAfterDays: number;
  visibility: Visibility;
  /** `graph.proposed_min_confidence`; null: only confirmed proposed links count (G5). */
  proposedMinConfidence: number | null;
  /** Every non-rejected rule of the scope (loaded once per search) for the `same-relation` group. */
  visibleRules: () => readonly VersionRow[];
}

/** A head before bundling: the visible version, the rank of its hit and the matched variants. */
export interface HeadHit {
  row: VersionRow;
  /** Null when the bundle answers a read, not a search hit. */
  rankA: number | null;
  /** Cosine of stage b, null when b did not find the head. */
  rankB: number | null;
  /** RRF sum of a and b, null when b did not run. */
  rankRrf: number | null;
  /** Stage c score, null when the head was not sent or c did not run. */
  rankReranker: number | null;
  foundVia: string[];
  /** Section 7.6a; null for a read and for hits past the first 50 candidates of stage a. */
  coverage: number | null;
  matchedTerms: number | null;
}

interface SourceRow {
  id: string;
  kind: "jamie" | "mail" | "chat" | "manual";
  title: string | null;
  occurred_at: string | null;
  thread: string | null;
  link: string | null;
  excerpt: string | null;
  fetched_at: string;
}

interface AttachmentRow {
  n: number;
  filename: string;
  text: string | null;
}

const SOURCE_COLUMNS = "id, kind, title, occurred_at, thread, link, excerpt, fetched_at";

/** The start of a mail or attachment text, so an entry never carries a whole mail. */
function shorten(text: string | null): string | null {
  if (text === null) return null;
  const chars = Array.from(text);
  if (chars.length <= EXCERPT_CHARS) return text;
  return chars.slice(0, EXCERPT_CHARS - ELLIPSIS.length).join("").trimEnd() + ELLIPSIS;
}

function group(kind: Group["kind"], all: readonly (Entry | Redacted)[]): Group | null {
  if (all.length === 0) return null;
  const entries = all.slice(0, GROUP_ENTRIES);
  return { kind, count: all.length, entries, more: all.length - entries.length };
}

/** Computed links of §6 (source, thread, attachment, supersedes, relations) never await a person. */
const COMPUTED = { origin: "deterministic", proposed: false } as const;
/** Sources, attachments and entities are not adopted (docs/approval-modes.md §9). */
const NOT_ADOPTED = { adoption: null } as const;

function marks(via: CountedLink | undefined): Pick<Entry, "origin" | "proposed" | "auto_adopted"> {
  if (via === undefined) return COMPUTED;
  return { origin: via.link.origin, proposed: via.proposed, ...adoptedMark(via) };
}

/** An adopted link counts in bundles (G5) and says so: no person looked at it (docs/structure-adoption.md §7). */
function adoptedMark(via: CountedLink): { auto_adopted?: true } {
  return via.link.auto_adopted_at === null ? {} : { auto_adopted: true };
}

function ruleEntry(db: Db, zone: string, row: VersionRow, via?: CountedLink): Entry | Redacted {
  return redactedRead(db, ruleRef(row.rule_id)) ?? {
    ref: ruleRef(row.rule_id, row.version),
    kind: row.kind,
    date: row.said_at,
    title: row.statement,
    excerpt: row.quote,
    link: row.source_link,
    ...marks(via),
    adoption: adoptionOf(db, row, zone),
  };
}

const SOURCE_ENTRY_KIND = { jamie: "meeting", mail: "mail", chat: "chat" } as const;

function sourceEntry(db: Db, source: SourceRow & { kind: keyof typeof SOURCE_ENTRY_KIND }): Entry | Redacted {
  return redactedRead(db, sourceRef(source.id)) ?? {
    ref: sourceRef(source.id),
    kind: SOURCE_ENTRY_KIND[source.kind],
    date: source.occurred_at ?? source.fetched_at,
    title: source.title ?? source.id,
    excerpt: shorten(source.excerpt),
    link: source.link,
    ...COMPUTED,
    ...NOT_ADOPTED,
  };
}

function lastReviewedAt(db: Db, row: VersionRow): string {
  const latest = db
    .prepare(
      `SELECT max(decided_at) AS at FROM decision WHERE rule_id = ? AND kind IN ('confirm', 'review')`,
    )
    .get(row.rule_id) as { at: string | null };
  return latest.at ?? row.created_at;
}

/** A linked rule (predecessor/successor) as long as it is not rejected (invariant 8). */
function linkedRule(db: Db, id: string | null): VersionRow | null {
  if (id === null) return null;
  const row = currentVersion(db, id);
  return row === undefined || row.status === "rejected" ? null : row;
}

function newestFirst(a: VersionRow, b: VersionRow): number {
  return b.said_at.localeCompare(a.said_at) || b.seq - a.seq;
}

interface RuleHit {
  row: VersionRow;
  via?: CountedLink;
}

/** Linked rules that pass the head filter, newest first. */
function linkedRuleHits(
  db: Db,
  links: ReadonlyMap<string, CountedLink>,
  ctx: BundleContext,
  skip: string,
): RuleHit[] {
  const hits: RuleHit[] = [];
  for (const [id, via] of links) {
    if (id === skip) continue;
    const row = currentVersion(db, id);
    if (row === undefined || !isVisible(row, ctx.visibility)) continue;
    hits.push({ row, via });
  }
  return hits.sort((a, b) => newestFirst(a.row, b.row));
}

/** Rules sharing a relation (§8) or a counted link to a head entity or one of its ancestors (G8). */
function sameRelation(
  db: Db,
  row: VersionRow,
  relations: ReturnType<typeof relationsOf>,
  entityIds: readonly string[],
  ctx: BundleContext,
  view: GraphView,
): RuleHit[] {
  const hits = new Map<string, RuleHit>();
  if (relations.length > 0) {
    for (const other of ctx.visibleRules()) {
      if (other.rule_id === row.rule_id || !isVisible(other, ctx.visibility)) continue;
      if (sharesRelation(relations, relationsOf(other))) hits.set(other.rule_id, { row: other });
    }
  }
  if (entityIds.length > 0) {
    const linked = rulesLinkedTo(db, selfAndAncestors(db, entityIds), view);
    for (const hit of linkedRuleHits(db, linked, ctx, row.rule_id)) {
      if (!hits.has(hit.row.rule_id)) hits.set(hit.row.rule_id, hit);
    }
  }
  return [...hits.values()].sort((a, b) => newestFirst(a.row, b.row));
}

function pathItems(db: Db, id: string): HeadEntity["path"] {
  return pathOf(db, id).map((p) => (isRedacted(p) ? p : { ref: entityRef(p.id), name: p.name, type: p.type }));
}

/** The attachments of a source, as entries or, with the source redacted, counted without name or text. */
function attachmentEntries(db: Db, source: SourceRow, attachments: readonly AttachmentRow[]): (Entry | Redacted)[] {
  return attachments.map(
    (a) =>
      redactedRead(db, sourceRef(source.id), attachmentRef(source.id, a.n)) ?? {
        ref: attachmentRef(source.id, a.n),
        kind: "attachment" as const,
        date: source.occurred_at ?? source.fetched_at,
        title: a.filename,
        excerpt: shorten(a.text),
        link: null,
        ...COMPUTED,
        ...NOT_ADOPTED,
      },
  );
}

/** Days before `expires_on` from which a rule is worth asking about (D136). */
const EXPIRY_NOTICE_DAYS = 14;

function expiresSoon(expiresOn: string | null, day: string): boolean {
  return expiresOn !== null && daysBetween(day, expiresOn) <= EXPIRY_NOTICE_DAYS;
}

/** Section 8: head, groups in fixed order (empty ones omitted) and the line. */
export function buildBundle(db: Db, hit: HeadHit, ctx: BundleContext): Bundle {
  const { row } = hit;
  if (row.status === "rejected") throw new Error(`rejected rule ${row.rule_id} cannot head a bundle`);
  const source = db
    .prepare(`SELECT ${SOURCE_COLUMNS} FROM current_source WHERE id = ?`)
    .get(row.source_id) as SourceRow | undefined;
  if (source === undefined) throw new Error(`source of ${row.rule_id} is missing`);

  const reviewedAt = lastReviewedAt(db, row);
  const adoption = adoptionOf(db, row, ctx.zone);
  const age = ageDays(reviewedAt, ctx.now, ctx.zone);
  const recheck = row.status === "confirmed" && (age > ctx.recheckAfterDays || expiresSoon(row.expires_on, targetDay(ctx.visibility)));
  const relations = relationsOf(row);
  const view: GraphView = {
    scope: ctx.scope,
    zone: ctx.zone,
    day: targetDay(ctx.visibility),
    minConfidence: ctx.proposedMinConfidence,
  };
  const entities = linkedEntities(db, row.rule_id, view).map((linked) => ({
    linked,
    path: pathItems(db, linked.id),
  }));

  const sourceMark = markOf(db, sourceRef(source.id));
  const head: Head = {
    ref: ruleRef(row.rule_id, row.version),
    kind: row.kind,
    date: row.said_at,
    title: row.statement,
    excerpt: row.quote,
    link: row.source_link ?? source.link,
    scope: ctx.scope,
    status: row.status,
    unconfirmed: row.status === "proposed",
    adoption,
    valid_from: row.valid_from,
    valid_until: row.valid_until,
    expires_on: row.expires_on,
    superseded_by: row.superseded_by,
    last_reviewed_at: reviewedAt,
    age_days: age,
    recheck: recheck ? RECHECK : null,
    source: {
      kind: source.kind,
      id: source.id,
      quote: row.quote,
      timestamp: row.timestamp_s === null ? null : formatOffset(row.timestamp_s),
      link: row.source_link ?? source.link,
      ...(sourceMark === undefined ? {} : { redacted: sourceMark }),
    },
    speaker: row.speaker,
    relations,
    rank: { a: hit.rankA, b: hit.rankB, rrf: hit.rankRrf, reranker: hit.rankReranker },
    found_via: hit.foundVia,
    coverage: hit.coverage,
    matched_terms: hit.matchedTerms,
    entities: entities
      .filter(({ linked }) => tombstoneOf(db, entityRef(linked.id)) === undefined)
      .slice(0, HEAD_ENTITIES)
      .map(({ linked, path }) => {
        const self = path[path.length - 1];
        if (self === undefined || isRedacted(self)) throw new Error(`entity ${linked.id} has no path`);
        return { ...self, path, proposed: linked.proposed, ...adoptedMark(linked) };
      }),
  };

  const thread =
    source.kind === "mail" && source.thread !== null
      ? (db
          .prepare(
            `SELECT ${SOURCE_COLUMNS} FROM current_source WHERE kind = 'mail' AND thread = ? AND id <> ?
             ORDER BY occurred_at DESC, id`,
          )
          .all(source.thread, source.id) as (SourceRow & { kind: "mail" })[])
      : [];
  const attachments = db
    .prepare("SELECT n, filename, text FROM current_source_attachment WHERE source_id = ? ORDER BY n")
    .all(source.id) as AttachmentRow[];
  const predecessor = linkedRule(db, row.supersedes);
  const successor = linkedRule(db, row.superseded_by);
  const contradicting = linkedRuleHits(db, contradictingRules(db, row.rule_id, view), ctx, row.rule_id);
  const related = sameRelation(db, row, relations, entities.map((e) => e.linked.id), ctx, view);

  const groups = [
    group("source", source.kind === "manual" ? [] : [sourceEntry(db, { ...source, kind: source.kind })]),
    group("thread", thread.map((mail) => sourceEntry(db, mail))),
    group("attachment", attachmentEntries(db, source, attachments)),
    group(
      "entity",
      entities.map(
        ({ linked, path }) =>
          redactedRead(db, entityRef(linked.id)) ?? {
            ref: entityRef(linked.id),
            kind: "entity" as const,
            date: linked.link.valid_from,
            title: path.map((p) => (isRedacted(p) ? REDACTED_TEXT : p.name)).join(" › "),
            excerpt: null,
            link: null,
            ...marks(linked),
            ...NOT_ADOPTED,
          },
      ),
    ),
    group("predecessor", predecessor === null ? [] : [ruleEntry(db, ctx.zone, predecessor)]),
    group("successor", successor === null ? [] : [ruleEntry(db, ctx.zone, successor)]),
    group("contradicts", contradicting.map((h) => ruleEntry(db, ctx.zone, h.row, h.via))),
    group("same-relation", related.map((h) => ruleEntry(db, ctx.zone, h.row, h.via))),
  ].filter((g): g is Group => g !== null);

  const line = buildLine(
    {
      kind: row.kind,
      status: row.status,
      autoAdopted: adoption?.kind === "auto",
      saidAt: row.said_at,
      statement: row.statement,
      ageDays: age,
      recheck,
      source: source.kind === "manual" ? null : SOURCE_ENTRY_KIND[source.kind],
      thread: thread.length,
      attachments: attachments.length,
      unread: attachments.filter((a) => a.text === null).length,
      entities: entities.length,
      replaces: predecessor?.rule_id ?? null,
      supersededBy: successor?.rule_id ?? null,
      contradicting: contradicting.length,
      related: related.length,
      proposed: groups.flatMap((g) => g.entries).filter((e) => !isRedacted(e) && e.proposed).length,
    },
    ctx.zone,
  );
  return { head, groups, line };
}
