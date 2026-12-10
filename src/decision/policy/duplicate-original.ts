import { trustGroundsOf } from "../../config/approval.js";
import type { Db } from "../../db/connection.js";
import { isOpenWhereStated, sameStatementKey, statementKey } from "../../domain/kinds/same-statement.js";
import { requestOf, storedStatement, type StoredRow } from "../../domain/kinds/stored-request.js";
import { RULE_NOT_REDACTED } from "../../domain/redacted.js";
import { todayIn } from "../../domain/time.js";
import { duplicateCandidates, duplicateSearch } from "../../search/duplicates.js";
import { everDismissedByPerson, hasOpenConflict } from "../../trust/grounds.js";
import type { DuplicateExclusion, VolumeExclusion } from "../../trust/rerun-schemas.js";
import { isDiscardOriginal } from "../../trust/standing-discard.js";
import type { Classification } from "./classify.js";
import { dueCommitment, personAsked } from "./discard-match.js";
import { DUPLICATE_COVERAGE, normalize } from "./ruleset.js";
import { classifyRow, SOURCE_NOT_REDACTED, TRUST_RERUN_LIMIT, type PairReading } from "./trust-refresh.js";

/*
 * The one predicate of a held duplicate and of `volume` (D481, D480): what the measurement counts is what the standing
 * discard policy (E-046) may drop, so the number a person reads before attesting is the number that goes. It decides
 * nothing and writes no decision; the classifications of open heads fill the reading cache (`source_reading`), which the
 * measurement rolls back.
 *
 * What it assumes of its caller, as the approval rerun does it: `row` is a proposal of `FOLLOWED` (`trust-refresh.ts`:
 * open, never decided, not waiting for the judge), so a person's decision and the judge's wait are not read again here;
 * and `volume` counts only as the first exception, which `volumeExclusion` leaves to the caller (E-046). The writer's
 * matcher (`standing-match.ts`) reads `FOLLOWED` again and checks the first exception itself.
 */

/**
 * Heads the search for a similar original reads at most: the depth to which stage a computes a coverage (section 7.6a of
 * the search). Beyond it a head could only count by its equal wording. A search that had more counts as `truncated`.
 */
export const SIMILAR_CANDIDATES = 50;

/**
 * Heads with the same statement one proposal reads at most. The confirmed ones come first, then the older open ones by
 * `rule.seq`, so the bound cuts the youngest of these; the first fit one decides, so it matters only where all read before
 * are unfit. Many equal sources must not make the synchronous page long (security review of D481). What it leaves unread
 * counts as `same|unchecked`.
 */
export const SAME_HEADS = 50;

/**
 * Open heads one page classifies at most, for `same` and `similar` together: two per proposal of a full page, a fixed
 * number, so a page with fewer proposals may classify more heads than that for each. A head classified before in the page
 * is free, a confirmed one needs none. What it leaves unclassified is never an original (`same|unchecked`, `similar|unchecked`).
 */
export const HEAD_CLASSIFICATIONS = 2 * TRUST_RERUN_LIMIT;

/**
 * Open heads one call (intake, settle, source refresh) classifies at most for its one proposal: the two of a proposal of a
 * full page, so an extraction batch of many duplicates does not lengthen the agent's request without limit (S4).
 */
export const CALL_HEAD_CLASSIFICATIONS = 2;

export type Head = StoredRow & { seq: number };

/** The statements of one {@link sameStatementKey}: the confirmed rules valid today, and per open proposal its `rule.seq`, in its order. */
interface StatementGroup {
  confirmed: string[];
  open: Map<string, number>;
}

/**
 * The scope's statements by {@link sameStatementKey}, and, where the ground `two-sources` is on, the sources of its open
 * proposals by the ground's own key ({@link statementKey}), which a discard could take a partner from.
 */
interface StatementIndex {
  same: ReadonlyMap<string, StatementGroup>;
  pairs: ReadonlyMap<string, ReadonlySet<string>> | null;
  /** A bound left possible partners unread: the proposal counts as a pair (fail closed). */
  pairsCut: boolean;
}

/**
 * What one page shares: the classification of each open head (one entry per fresh one, so its size is what
 * `classifications` bounds), the rules it adopted, which the index may still list as open, and the index, read once where
 * needed. `reach` says what the index reads: every statement of the scope (`scope`, a page of the approval rerun), or for
 * the one proposal of a call only what its search finds (`search`, S4), so an intake never reads the whole scope.
 */
export interface DuplicatePage {
  scope: string;
  context: PairReading;
  heads: Map<string, Classification>;
  adopted: Set<string>;
  reach: "scope" | "search";
  classifications: number;
  index?: StatementIndex;
}

export const duplicatePage = (scope: string, context: PairReading): DuplicatePage => ({
  scope,
  context,
  heads: new Map(),
  adopted: new Set(),
  reach: "scope",
  classifications: HEAD_CLASSIFICATIONS,
});

/** The page of one call for one proposal (intake, settle, source refresh): never used for a second proposal. */
export const callPage = (scope: string, context: PairReading): DuplicatePage => ({
  scope,
  context,
  heads: new Map(),
  adopted: new Set(),
  reach: "search",
  classifications: CALL_HEAD_CLASSIFICATIONS,
});

const CONFLICTS = ["contra-overlap", "contra-supersedes", "contra-key"];

/** Why a person's own say or a debt keeps a proposal out of any discard, for a duplicate and for `volume` alike. */
function keptForPerson(db: Db, row: Head): "commitment-due" | "person-ask" | "predecessor-ask" | null {
  if (dueCommitment(row)) return "commitment-due";
  if (personAsked(db, row.rule_id) || everDismissedByPerson(db, row.rule_id)) return "person-ask";
  return predecessorAsked(db, row.rule_id) ? "predecessor-ask" : null;
}

/**
 * A person asked about, or dismissed an ask of, a proposal `ruleId` took the place of, along the whole chain of
 * `proposal_replaced` back (fail closed, P-10575): a re-proposal after expiry or a newer source version must not lose the
 * person's say. The trigger of scope 0073 reads the same through the view `discard_person_asked`.
 */
function predecessorAsked(db: Db, ruleId: string): boolean {
  return (
    db
      .prepare(
        `WITH RECURSIVE back(id) AS (SELECT rule_id FROM proposal_replaced WHERE by_rule_id = ? UNION SELECT x.rule_id FROM proposal_replaced x JOIN back b ON x.by_rule_id = b.id)
         SELECT 1 FROM back b JOIN trust_ask a ON a.rule_id = b.id WHERE a.asked_by GLOB 'person:*' OR a.outcome = 'dismissed' LIMIT 1`,
      )
      .get(ruleId) !== undefined
  );
}

/**
 * Why `volume` may not drop `row`, the first reason, or null: a person's say or a debt, a proposal that replaces another,
 * or one others were rejected behind (§17.8).
 */
export function volumeExclusion(db: Db, row: Head): VolumeExclusion | null {
  const kept = keptForPerson(db, row);
  if (kept !== null) return kept;
  // Depth only: the rerun's FOLLOWED rows never supersede; a writer handed another row still must not discard it.
  if (row.supersedes !== null) return "supersedes";
  return isDiscardOriginal(db, row.rule_id) ? "kept-original" : null;
}

/** A confirmed rule or an open proposal, neither it nor its source erased: what may be an original. */
const HOLDS = `${RULE_NOT_REDACTED} AND ${SOURCE_NOT_REDACTED} AND (c.status = 'confirmed' OR EXISTS (SELECT 1 FROM open_proposal q WHERE q.rule_id = r.id))`;

/** A confirmed rule valid on the day, which is bound three times. */
const VALID_ON = "(c.valid_from <= ? AND (c.valid_until IS NULL OR c.valid_until > ?) AND (c.expires_on IS NULL OR c.expires_on >= ?))";

/** The original `id` where it stands now, not settled: a confirmed rule valid today, or an open proposal older than `row`. */
function standing(db: Db, id: string, row: Head, page: DuplicatePage): Head | undefined {
  const today = todayIn(page.context.search.zone, page.context.now);
  const head = db
    .prepare(
      `SELECT c.*, r.seq AS seq FROM rule r JOIN current_version c ON c.rule_id = r.id
        WHERE r.id = ? AND r.id <> ? AND ${HOLDS}
          AND CASE c.status WHEN 'confirmed' THEN ${VALID_ON} ELSE r.seq < ? END`,
    )
    .get(id, row.rule_id, today, today, today, row.seq) as Head | undefined;
  return head !== undefined && isOpenWhereStated(head) ? head : undefined;
}

const keyOf = (scope: string, row: StoredRow): string | null => sameStatementKey(row.kind, storedStatement(scope, row));

/**
 * One read of every statement of the scope by key, so a confirmed original of a group of any size is seen, which the
 * duplicate query with its three heads is not. Whether a statement stands is read again at each use ({@link standing}).
 */
function statementIndex(db: Db, page: DuplicatePage): StatementIndex {
  const today = todayIn(page.context.search.zone, page.context.now);
  const rows = db
    .prepare(`SELECT c.*, r.seq AS seq FROM rule r JOIN current_version c ON c.rule_id = r.id WHERE ${HOLDS} AND (c.status <> 'confirmed' OR ${VALID_ON}) ORDER BY r.seq`)
    .all(today, today, today) as Head[];
  return indexed(rows, page, false);
}

/**
 * The index of one call's proposal (S4): of the heads its search finds, those with the pair key of `row`
 * ({@link statementKey}). The index serves only this proposal, and both of its uses need that key: a head of its
 * {@link sameStatementKey} group has it (that key contains it), and so has a partner of `two-sources`. Other heads the
 * search finds (an OR search, so any rule with a common word) can be neither and do not count against a bound.
 *
 * A head the search misses is no original, so the call holds what the scope's index might discard, never the reverse.
 * The partners of `two-sources` are read the same way, as the ground itself finds them (§17.4, `sameStatement` reads the
 * same search); a fact or trait with a key, whose pair key leaves the wording out, also by its key fields. Every other
 * partner says the proposal's normalised wording, so it holds every term the search asks for and is a match of it: the
 * search misses none while stage a's pool is not full (`truncated`). Where the pool is full, or the partners or the key
 * fields exceed {@link SAME_HEADS}, a partner may lie beyond what is read: it fails closed as a pair.
 */
function searchedIndex(db: Db, row: Head, page: DuplicatePage): StatementIndex {
  const today = todayIn(page.context.search.zone, page.context.now);
  const wanted = statementKey(row.kind, requestOf(page.scope, row));
  if (wanted === null) return indexed([], page, false);
  const { candidates, truncated } = duplicateSearch(db, { statement: row.statement, keywords: [] }, [row.rule_id], page.context.search, page.context.now, Number.POSITIVE_INFINITY);
  const read = db.prepare(
    `SELECT c.*, r.seq AS seq FROM rule r JOIN current_version c ON c.rule_id = r.id
      WHERE r.id IN (SELECT value FROM json_each(?)) AND c.kind = ? AND ${HOLDS} AND (c.status <> 'confirmed' OR ${VALID_ON}) ORDER BY r.seq`,
  );
  const found = read.all(JSON.stringify(candidates.map((d) => d.row.rule_id)), row.kind, today, today, today) as Head[];
  const rows = found.filter((head) => statementKey(head.kind, requestOf(page.scope, head)) === wanted);
  const keyed = keyedPartners(db, row, page);
  const seen = new Set(rows.map((r) => r.rule_id));
  const partners = keyed === null ? [] : keyed.filter((r) => !seen.has(r.rule_id));
  const cut = truncated || rows.length > SAME_HEADS || keyed?.length === SAME_HEADS + 1 || keyed?.length === SAME_HEADS + 1;
  return indexed([...rows, ...partners].sort((a, b) => a.seq - b.seq), page, cut);
}

/** Key fields of a fact or trait whose pair key leaves the wording out (`statementKey`, D437). */
const KEY_FIELDS: Readonly<Partial<Record<string, readonly string[]>>> = { fact: ["subject", "key"], trait: ["person", "key"] };

/**
 * The open mail proposals of other sources that share the key fields of `row`, a fact or trait with a key, up to one more
 * than {@link SAME_HEADS}; null where the ground is off or the pair key holds the wording, which the search reads.
 */
function keyedPartners(db: Db, row: Head, page: DuplicatePage): Head[] | null {
  const fields = KEY_FIELDS[row.kind];
  if (fields === undefined || !row.source_id.startsWith("mail:") || !trustGroundsOf(page.context.approval, page.scope).includes("two-sources")) return null;
  const details = row.details === null ? null : (JSON.parse(row.details) as Record<string, unknown> | null);
  if (details?.key === null || details?.key === undefined) return null;
  // Only string fields narrow the read; any other stays out of the filter, so the read is a superset of the key's partners.
  const named = fields.filter((field) => typeof details[field] === "string");
  const where = named.map((field) => `json_extract(c.details, '$.${field}') = ?`).join(" AND ");
  const today = todayIn(page.context.search.zone, page.context.now);
  return db
    .prepare(
      `SELECT c.*, r.seq AS seq FROM rule r JOIN current_version c ON c.rule_id = r.id
        WHERE c.kind = ? AND c.status = 'proposed' AND c.source_id GLOB 'mail:*' AND c.source_id <> ? AND r.id <> ?
          ${where === "" ? "" : `AND ${where}`} AND ${HOLDS} AND (c.status <> 'confirmed' OR ${VALID_ON})
        ORDER BY r.seq LIMIT ?`,
    )
    .all(row.kind, row.source_id, row.rule_id, ...named.map((field) => details[field]), today, today, today, SAME_HEADS + 1) as Head[];
}

/** Statements by key, and the sources of open mail proposals by the pair key where `two-sources` is on. */
function indexed(rows: readonly Head[], page: DuplicatePage, pairsCut: boolean): StatementIndex {
  const same = new Map<string, StatementGroup>();
  const pairs = trustGroundsOf(page.context.approval, page.scope).includes("two-sources") ? new Map<string, Set<string>>() : null;
  for (const row of rows) {
    if (!isOpenWhereStated(row)) continue;
    const key = keyOf(page.scope, row);
    if (key === null) continue;
    const group = same.get(key) ?? { confirmed: [], open: new Map<string, number>() };
    same.set(key, group);
    if (row.status === "confirmed") group.confirmed.push(row.rule_id);
    else group.open.set(row.rule_id, row.seq);
    if (pairs === null || row.status !== "proposed" || !row.source_id.startsWith("mail:")) continue;
    const pairKey = statementKey(row.kind, requestOf(page.scope, row));
    if (pairKey === null) continue;
    const sources = pairs.get(pairKey) ?? new Set<string>();
    pairs.set(pairKey, sources.add(row.source_id));
  }
  return { same, pairs, pairsCut: pairs !== null && pairsCut };
}

/** The ids of the group in the order they are read: confirmed, adopted by this page, then the open ones older than `row`. */
function* inOrder(group: StatementGroup, row: Head, page: DuplicatePage): Generator<string> {
  yield* group.confirmed;
  for (const id of page.adopted) if (group.open.has(id)) yield id;
  for (const [id, seq] of group.open) {
    if (seq >= row.seq) return;
    if (!page.adopted.has(id)) yield id;
  }
}

/** The heads read, and whether a bound left one unread. */
interface Found {
  heads: readonly Head[];
  unread: boolean;
}

function indexOf(db: Db, row: Head, page: DuplicatePage): StatementIndex {
  page.index ??= page.reach === "scope" ? statementIndex(db, page) : searchedIndex(db, row, page);
  return page.index;
}

/** The heads that say the same as `row`, up to {@link SAME_HEADS}; the first confirmed one ends the search, it is the best original. */
function sameHeads(db: Db, row: Head, page: DuplicatePage): Found {
  const heads: Head[] = [];
  const key = keyOf(page.scope, row);
  if (key === null) return { heads, unread: false };
  const group = indexOf(db, row, page).same.get(key);
  if (group === undefined) return { heads, unread: false };
  let reads = 0;
  for (const id of inOrder(group, row, page)) {
    if (reads === SAME_HEADS) return { heads, unread: true };
    reads += 1;
    const head = standing(db, id, row, page);
    if (head === undefined) continue;
    heads.push(head);
    if (head.status === "confirmed") break;
  }
  return { heads, unread: false };
}

/** The heads that resemble `row` as `contra-duplicate` means it (§5.4), to {@link SIMILAR_CANDIDATES} instead of three. */
function similarHeads(db: Db, row: Head, page: DuplicatePage): { heads: readonly Head[]; truncated: boolean } {
  const query = requestOf(page.scope, row);
  const found = duplicateCandidates(db, query, [row.rule_id], page.context.search, page.context.now, SIMILAR_CANDIDATES + 1);
  const statement = normalize(query.statement);
  const heads = found
    .slice(0, SIMILAR_CANDIDATES)
    .filter((d) => (d.coverage ?? 0) >= DUPLICATE_COVERAGE || normalize(d.row.statement) === statement)
    .map((d) => standing(db, d.row.rule_id, row, page))
    .filter((head): head is Head => head !== undefined);
  return { heads, truncated: found.length > SIMILAR_CANDIDATES };
}

/**
 * Whether `row` and another open proposal may still become a pair of the ground `two-sources` (architecture.md §17.4),
 * which a discard of `row` would end for good: the ground is on, both come from mails of no common thread and say the
 * same by the ground's own key, the other older or younger. What else the pair needs (the judge's answer, a sighting in
 * Sent, independence) can come later, so it is not read here. One query a proposal over at most {@link SAME_HEADS} other
 * sources; where more say it, the bound fails closed: it counts as a pair and is never discarded (security review of S2).
 */
function mayBePair(db: Db, row: Head, page: DuplicatePage): boolean {
  const { pairs, pairsCut } = indexOf(db, row, page);
  if (pairs === null || !row.source_id.startsWith("mail:")) return false;
  if (pairsCut) return true;
  const key = statementKey(row.kind, requestOf(page.scope, row));
  const sources = key === null ? undefined : pairs.get(key);
  if (sources === undefined) return false;
  const others: string[] = [];
  for (const source of sources) {
    if (source === row.source_id) continue;
    if (others.length === SAME_HEADS) return true;
    others.push(source);
  }
  if (others.length === 0) return false;
  return (
    db
      .prepare(
        `SELECT 1 FROM json_each(?) o
          WHERE NOT EXISTS (SELECT 1 FROM current_source a JOIN current_source b ON b.thread = a.thread WHERE a.id = ? AND b.id = o.value)
          LIMIT 1`,
      )
      .get(JSON.stringify(others), row.source_id) !== undefined
  );
}

type Unfit = "foreign-original" | "held-original" | "unchecked";

/** Why an open head is no original to rely on: it is not internal and the proposal is, another exception holds it, or the page may classify no more. */
function unfit(db: Db, head: Head, classification: Classification, page: DuplicatePage): Unfit | null {
  if (head.status === "confirmed") return null;
  const key = `${head.rule_id}@${String(head.version)}`;
  let own = page.heads.get(key);
  if (own === undefined) {
    if (page.heads.size >= page.classifications) return "unchecked";
    own = classifyRow(db, page.scope, head, page.context, []);
    page.heads.set(key, own);
  }
  if (classification.sender === "internal" && own.sender !== "internal") return "foreign-original";
  const patterns = new Set(own.patterns);
  return own.exceptions.some((e) => e !== "contradiction") || CONFLICTS.some((c) => patterns.has(c)) ? "held-original" : null;
}

type Likeness = "same" | "similar";

/** The original a held duplicate repeats, its row for the writer, or the first reason that keeps it out. */
export type DuplicateOutcome = { likeness: Likeness; original: Head } | { excluded: DuplicateExclusion };

/** {@link DuplicateOutcome}, and whether the search for a similar head had more than it reads. */
export type DuplicateVerdict = DuplicateOutcome & { truncated?: boolean };

/** One held proposal whose patterns name `contra-duplicate`: what it repeats, or the first reason that keeps it out. */
export function duplicateOriginal(db: Db, row: Head, classification: Classification, page: DuplicatePage): DuplicateVerdict {
  const same = sameOriginal(db, row, classification, page);
  if (same !== null) return same;
  const { heads, truncated } = similarHeads(db, row, page);
  if (heads.length === 0) return { excluded: "none|no-original", truncated };
  return { ...originalOf(db, row, classification, "similar", { heads, unread: false }, page), truncated };
}

/**
 * The first half of {@link duplicateOriginal}, all a writer needs, since the policy drops only `same` (§17.8 point 1): the
 * verdict where a head says the same, else null without the search for a similar one, which costs a search per proposal.
 */
export function sameOriginal(db: Db, row: Head, classification: Classification, page: DuplicatePage): DuplicateOutcome | null {
  const patterns = new Set(classification.patterns);
  if (row.supersedes !== null || CONFLICTS.some((c) => patterns.has(c))) return { excluded: "none|conflict-pattern" };
  const equal = sameHeads(db, row, page);
  return equal.heads.length > 0 || equal.unread ? originalOf(db, row, classification, "same", equal, page) : null;
}

/**
 * The exceptions a duplicate the policy drops may be held by (§17.8 point 1): `contradiction` by `contra-duplicate`, and
 * `volume`, the policy's other hit, which says only that one source gave many proposals and guards nothing the original
 * lacks. Any other (`injection`, `payment`, `uncertain` …) is a doubt a person judges on this proposal itself.
 */
const DUPLICATE_HELD_BY: ReadonlySet<string> = new Set(["contradiction", "volume"]);

/**
 * The first fit head, a confirmed one before an open one; else why not, `unchecked` before the rest: an unchecked head may
 * be fit. For `same` also the policy's own: an exception beyond {@link DUPLICATE_HELD_BY}, a possible pair of
 * `two-sources`, and a proposal others were rejected behind, which only a confirmed rule may stand in for (§17.8).
 */
function originalOf(db: Db, row: Head, classification: Classification, likeness: Likeness, { heads, unread }: Found, page: DuplicatePage): DuplicateOutcome {
  const kept = keptForPerson(db, row) ?? (hasOpenConflict(db, row.rule_id) ? "open-conflict" : null);
  if (kept !== null) return { excluded: `${likeness}|${kept}` };
  if (likeness === "same" && classification.exceptions.some((e) => !DUPLICATE_HELD_BY.has(e))) return { excluded: "same|other-exception" };
  if (likeness === "same" && mayBePair(db, row, page)) return { excluded: "same|pair" };
  const confirmedOnly = likeness === "same" && isDiscardOriginal(db, row.rule_id);
  let first: Unfit | "kept-original" | null = unread ? "unchecked" : null;
  for (const head of [...heads].sort((a, b) => Number(b.status === "confirmed") - Number(a.status === "confirmed"))) {
    const reason = confirmedOnly && head.status !== "confirmed" ? "kept-original" : unfit(db, head, classification, page);
    if (reason === null) return { likeness, original: head };
    first = reason === "unchecked" ? reason : (first ?? reason);
  }
  const reason = first ?? "held-original";
  return { excluded: reason === "kept-original" ? "same|kept-original" : `${likeness}|${reason}` };
}
