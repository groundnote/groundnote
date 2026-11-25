import type { Db } from "../../db/connection.js";
import { readStoredReading } from "../../domain/kinds/reading.js";
import { isOpenWhereStated, sameStatementKey } from "../../domain/kinds/same-statement.js";
import { requestOf, type StoredRow } from "../../domain/kinds/stored-request.js";
import { RULE_NOT_REDACTED } from "../../domain/redacted.js";
import { todayIn } from "../../domain/time.js";
import { duplicateCandidates } from "../../search/duplicates.js";
import { everDismissedByPerson, hasOpenConflict } from "../../trust/grounds.js";
import type { DuplicateExclusion, HeldDuplicates } from "../../trust/rerun-schemas.js";
import type { Classification } from "./classify.js";
import { dueCommitment } from "./discard-match.js";
import { DUPLICATE_COVERAGE, normalize } from "./ruleset.js";
import { classifyRow, SOURCE_NOT_REDACTED, TRUST_RERUN_LIMIT, type PairReading } from "./trust-refresh.js";

/*
 * The measurement of held duplicates and `volume` (D481), read only: counts of the approval rerun's page for a decision
 * on a standing discard policy (E-046). It decides nothing and stores nothing: what its classifications write as a cache
 * (`source_reading`) is rolled back. No text, no quote, no id leaves it.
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

type Head = StoredRow & { seq: number };

export const noDuplicates = (): HeldDuplicates => ({
  same: { confirmed: 0, open: 0 },
  similar: { confirmed: 0, open: 0 },
  excluded: {},
  truncated: 0,
  volume: { first: 0, any: 0, excluded: {} },
  union: { same_or_volume_first: 0, same_or_volume_any: 0, duplicate_or_volume_first: 0, duplicate_or_volume_any: 0 },
});

/** The statements of one {@link sameStatementKey}: the confirmed rules valid today, and per open proposal its `rule.seq`, in its order. */
interface StatementGroup {
  confirmed: string[];
  open: Map<string, number>;
}

type StatementIndex = ReadonlyMap<string, StatementGroup>;

/**
 * What one page shares: the classification of each open head (one entry per fresh one, so its size is what
 * {@link HEAD_CLASSIFICATIONS} bounds), the rules it adopted, which the index may still list as open, and the index of the
 * scope, read once where needed.
 */
export interface DuplicatePage {
  scope: string;
  context: PairReading;
  heads: Map<string, Classification>;
  adopted: Set<string>;
  index?: StatementIndex;
}

export const duplicatePage = (scope: string, context: PairReading): DuplicatePage => ({ scope, context, heads: new Map(), adopted: new Set() });

const CONFLICTS = ["contra-overlap", "contra-supersedes", "contra-key"];

/** Why a person's own say or a debt keeps a proposal out of any discard, for a duplicate and for `volume` alike. */
function keptForPerson(db: Db, row: Head): "commitment-due" | "person-ask" | null {
  if (dueCommitment(row)) return "commitment-due";
  const asked = db.prepare("SELECT 1 FROM trust_ask WHERE rule_id = ? AND asked_by GLOB 'person:*'").get(row.rule_id) !== undefined;
  return asked || everDismissedByPerson(db, row.rule_id) ? "person-ask" : null;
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

function keyOf(scope: string, row: StoredRow): string | null {
  return sameStatementKey(row.kind, { ...requestOf(scope, row), applies_when: readStoredReading(row.reading)?.applies_when?.value ?? null });
}

/**
 * One read of every statement of the scope by key, so a confirmed original of a group of any size is seen, which the
 * duplicate query with its three heads is not. Whether a statement stands is read again at each use ({@link standing}).
 */
function statementIndex(db: Db, page: DuplicatePage): StatementIndex {
  const today = todayIn(page.context.search.zone, page.context.now);
  const rows = db
    .prepare(`SELECT c.*, r.seq AS seq FROM rule r JOIN current_version c ON c.rule_id = r.id WHERE ${HOLDS} AND (c.status <> 'confirmed' OR ${VALID_ON}) ORDER BY r.seq`)
    .all(today, today, today) as Head[];
  const index = new Map<string, StatementGroup>();
  for (const row of rows) {
    const key = isOpenWhereStated(row) ? keyOf(page.scope, row) : null;
    if (key === null) continue;
    const group = index.get(key) ?? { confirmed: [], open: new Map<string, number>() };
    index.set(key, group);
    if (row.status === "confirmed") group.confirmed.push(row.rule_id);
    else group.open.set(row.rule_id, row.seq);
  }
  return index;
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

/** The heads that say the same as `row`, up to {@link SAME_HEADS}; the first confirmed one ends the search, it is the best original. */
function sameHeads(db: Db, row: Head, page: DuplicatePage): Found {
  const heads: Head[] = [];
  const key = keyOf(page.scope, row);
  if (key === null) return { heads, unread: false };
  page.index ??= statementIndex(db, page);
  const group = page.index.get(key);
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

type Unfit = "foreign-original" | "held-original" | "unchecked";

/** Why an open head is no original to rely on: it is not internal and the proposal is, another exception holds it, or the page may classify no more. */
function unfit(db: Db, head: Head, classification: Classification, page: DuplicatePage): Unfit | null {
  if (head.status === "confirmed") return null;
  const key = `${head.rule_id}@${String(head.version)}`;
  let own = page.heads.get(key);
  if (own === undefined) {
    if (page.heads.size >= HEAD_CLASSIFICATIONS) return "unchecked";
    own = classifyRow(db, page.scope, head, page.context, []);
    page.heads.set(key, own);
  }
  if (classification.sender === "internal" && own.sender !== "internal") return "foreign-original";
  const patterns = new Set(own.patterns);
  return own.exceptions.some((e) => e !== "contradiction") || CONFLICTS.some((c) => patterns.has(c)) ? "held-original" : null;
}

type Outcome = { likeness: "same" | "similar"; original: "confirmed" | "open" } | { excluded: DuplicateExclusion };
type Verdict = Outcome & { truncated?: boolean };

/** One held proposal whose patterns name `contra-duplicate`: what it repeats, or the first reason that keeps it out. */
function verdictOf(db: Db, row: Head, classification: Classification, page: DuplicatePage): Verdict {
  const patterns = new Set(classification.patterns);
  if (row.supersedes !== null || CONFLICTS.some((c) => patterns.has(c))) return { excluded: "none|conflict-pattern" };
  const equal = sameHeads(db, row, page);
  if (equal.heads.length > 0 || equal.unread) return originalOf(db, row, classification, "same", equal, page);
  const { heads, truncated } = similarHeads(db, row, page);
  if (heads.length === 0) return { excluded: "none|no-original", truncated };
  return { ...originalOf(db, row, classification, "similar", { heads, unread: false }, page), truncated };
}

/** The first fit head, a confirmed one before an open one; else why not, `unchecked` before the rest: an unchecked head may be fit. */
function originalOf(db: Db, row: Head, classification: Classification, likeness: "same" | "similar", { heads, unread }: Found, page: DuplicatePage): Outcome {
  const kept = keptForPerson(db, row) ?? (hasOpenConflict(db, row.rule_id) ? "open-conflict" : null);
  if (kept !== null) return { excluded: `${likeness}|${kept}` };
  let first: Unfit | null = unread ? "unchecked" : null;
  for (const head of [...heads].sort((a, b) => Number(b.status === "confirmed") - Number(a.status === "confirmed"))) {
    const reason = unfit(db, head, classification, page);
    if (reason === null) return { likeness, original: head.status === "confirmed" ? "confirmed" : "open" };
    first = reason === "unchecked" ? reason : (first ?? reason);
  }
  return { excluded: `${likeness}|${first ?? "held-original"}` };
}

/** Counts one held proposal, each at most once per counter; a read that fails counts as `none|unread` and the page goes on, unless it lost the transaction. */
export function countDuplicates(db: Db, row: Head, classification: Classification, counts: HeldDuplicates, page: DuplicatePage): void {
  const volume = { first: false, any: false };
  if (classification.exceptions.includes("volume")) {
    const kept = keptForPerson(db, row);
    if (kept === null) {
      volume.any = true;
      volume.first = classification.exceptions[0] === "volume";
    } else counts.volume.excluded[kept] = (counts.volume.excluded[kept] ?? 0) + 1;
  }
  const verdict = classification.patterns.includes("contra-duplicate") ? readVerdict(db, row, classification, page) : null;
  if (verdict?.truncated === true) counts.truncated += 1;
  if (verdict !== null && "excluded" in verdict) counts.excluded[verdict.excluded] = (counts.excluded[verdict.excluded] ?? 0) + 1;
  if (verdict !== null && "likeness" in verdict) counts[verdict.likeness][verdict.original] += 1;
  if (volume.any) counts.volume.any += 1;
  if (volume.first) counts.volume.first += 1;
  const duplicate = verdict !== null && "likeness" in verdict;
  const equal = duplicate && verdict.likeness === "same";
  if (equal || volume.first) counts.union.same_or_volume_first += 1;
  if (equal || volume.any) counts.union.same_or_volume_any += 1;
  if (duplicate || volume.first) counts.union.duplicate_or_volume_first += 1;
  if (duplicate || volume.any) counts.union.duplicate_or_volume_any += 1;
}

/** Carries what was read out of the transaction that is rolled back. */
class Read extends Error {
  constructor(readonly verdict: Verdict) {
    super("read only");
  }
}

/**
 * A failed read is counted, except where it cost the caller its transaction: after a full disk, an I/O error or no memory
 * SQLite rolls back all of it, and what a dry run does next would be stored. Then the run ends. A classification answers
 * such an error as `classifier-error`, so the transaction is checked after every read.
 */
function readVerdict(db: Db, row: Head, classification: Classification, page: DuplicatePage): Verdict {
  const within = db.inTransaction;
  let verdict: Verdict = { excluded: "none|unread" };
  try {
    db.transaction(() => {
      throw new Read(verdictOf(db, row, classification, page));
    })();
  } catch (error) {
    if (error instanceof Read) verdict = error.verdict;
    else page.context.log.error("duplicate-measure-error", { name: error instanceof Error ? error.name : "unknown" });
  }
  if (db.inTransaction !== within) throw new Error("the measurement of duplicates lost the transaction of its run");
  return verdict;
}
