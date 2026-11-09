import type { Db } from "../db/connection.js";
import { passageRef } from "../domain/ids.js";
import { RULE_NOT_REDACTED } from "../domain/redacted.js";
import { ageDays } from "../domain/time.js";
import { group, ruleEntry, shorten } from "./bundle.js";
import { isVisible, type Visibility } from "./filter.js";
import { buildPassageLine, buildWhy } from "./line.js";
import type { PassageHit } from "./passage-search.js";
import { VERSION_COLUMNS, type VersionRow } from "./rows.js";
import type { Bundle, Entry, FailedReason, Freshness, Group, PassageHead, UncheckedReason } from "./schemas.js";

/** The head of a passage bundle as stages a to c left it; `rankReranker` null where c did not score it. */
export interface PassageHeadHit {
  hit: PassageHit;
  rankA: number | null;
  rankB: number | null;
  rankRrf: number | null;
  rankReranker: number | null;
}

export interface PassageBundleContext {
  scope: string;
  zone: string;
  now: Date;
  visibility: Visibility;
  /** The other hits of the head's page, in pool order. */
  others: readonly PassageHit[];
  /** Rule ids that head a bundle of this answer: never repeated in a group. */
  headRules: ReadonlySet<string>;
  /** What the check before quoting found for this head (D408). */
  check: PassageCheckState;
}

/** The check of one passage head without its edit time: not asked and why, or the answer of the check port. */
export type PassageCheckState =
  | { state: "unchecked"; reason: UncheckedReason }
  | { state: "checked"; checked_at: string }
  | { state: "stale"; checked_at: string }
  | { state: "failed"; reason: FailedReason };

function freshnessOf(check: PassageCheckState, editedAt: string): Freshness {
  switch (check.state) {
    case "unchecked":
      return { state: "unchecked", edited_at: editedAt, checked_at: null, reason: check.reason };
    case "failed":
      return { state: "failed", edited_at: editedAt, checked_at: null, reason: check.reason };
    case "checked":
    case "stale":
      return { state: check.state, edited_at: editedAt, checked_at: check.checked_at, reason: null };
  }
}

interface PassageRow {
  title: string;
  heading_path: string | null;
  text: string;
  edited_at: string;
}

interface PageRow {
  link: string | null;
  fetched_at: string;
}

const COMPUTED = { origin: "deterministic", proposed: false, adoption: null } as const;

function readPassage(db: Db, hit: PassageHit): PassageRow | undefined {
  return db
    .prepare("SELECT title, heading_path, text, edited_at FROM passage WHERE source_id = ? AND version = ? AND passage_no = ?")
    .get(hit.sourceId, hit.version, hit.passageNo) as PassageRow | undefined;
}

function pathOf(row: PassageRow): string[] {
  return row.heading_path === null ? [] : (JSON.parse(row.heading_path) as string[]);
}

/** Entries that rest on the page, newest first, visible as a head would be; heads of this answer stay out. */
function pageEntries(db: Db, sourceId: string, ctx: PassageBundleContext): VersionRow[] {
  const rows = db
    .prepare(
      `SELECT ${VERSION_COLUMNS} FROM rule r JOIN current_version c ON c.rule_id = r.id
        WHERE c.source_id = ? AND c.status <> 'rejected' AND ${RULE_NOT_REDACTED} ORDER BY c.said_at DESC, r.seq DESC`,
    )
    .all(sourceId) as VersionRow[];
  return rows.filter((row) => isVisible(row, ctx.visibility) && !ctx.headRules.has(row.rule_id));
}

/**
 * The bundle of one passage head (D404): the passage as page text with its heading path, how current it
 * is, the entries that rest on the page (`source`) and the other hits of the page (`passage`). Null when
 * the passage was replaced since the search found it (a new version of the page in between).
 */
export function buildPassageBundle(db: Db, head: PassageHeadHit, ctx: PassageBundleContext): Bundle | null {
  const { hit } = head;
  const row = readPassage(db, hit);
  const page = db.prepare("SELECT link, fetched_at FROM current_source WHERE id = ? AND version = ?").get(hit.sourceId, hit.version) as PageRow | undefined;
  if (row === undefined || page === undefined) return null;
  const path = pathOf(row);
  const freshness = freshnessOf(ctx.check, row.edited_at);
  const passage: PassageHead = {
    ref: passageRef(hit.sourceId, hit.version, hit.passageNo),
    kind: "passage",
    scope: ctx.scope,
    title: row.title,
    heading_path: path,
    text: row.text,
    date: row.edited_at,
    link: page.link,
    source: { kind: "notion", id: hit.sourceId, version: hit.version, link: page.link, fetched_at: page.fetched_at },
    freshness,
    rank: { a: head.rankA, b: head.rankB, rrf: head.rankRrf, reranker: head.rankReranker },
    found_via: hit.foundVia,
    coverage: hit.coverage,
    matched_terms: hit.matchedTerms,
    why_found: buildWhy(hit.foundVia, row.text),
  };
  const entries = pageEntries(db, hit.sourceId, ctx);
  const more = ctx.others.flatMap((other): Entry[] => {
    const text = readPassage(db, other);
    if (text === undefined) return [];
    const otherPath = pathOf(text);
    return [
      {
        ref: passageRef(other.sourceId, other.version, other.passageNo),
        kind: "passage",
        date: text.edited_at,
        title: otherPath.length === 0 ? text.title : otherPath.join(" › "),
        excerpt: shorten(text.text),
        link: page.link,
        ...COMPUTED,
      },
    ];
  });
  const groups = [group("source", entries.map((e) => ruleEntry(db, ctx.zone, e))), group("passage", more)].filter((g): g is Group => g !== null);
  const line = buildPassageLine(
    { editedAt: row.edited_at, title: row.title, morePassages: more.length, entries: entries.length, freshness, ageDays: ageDays(row.edited_at, ctx.now, ctx.zone), linked: page.link !== null },
    ctx.zone,
  );
  return { head: passage, groups, line };
}

/** Whether the passage of a hit is still the page's current one: a new version replaces every passage. */
export function passageStands(db: Db, hit: PassageHit): boolean {
  return (
    db
      .prepare("SELECT 1 FROM passage p JOIN current_source s ON s.id = p.source_id AND s.version = p.version WHERE p.source_id = ? AND p.version = ? AND p.passage_no = ?")
      .get(hit.sourceId, hit.version, hit.passageNo) !== undefined
  );
}
