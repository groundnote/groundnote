import { buildWhy } from "./line.js";
import { isPassageHead, type AnyHead, type Bundle, type CompactBundle, type CompactGroup, type CompactSearchResponse, type FullSearchAnswer, type RelatedEntry, type SearchResponse } from "./schemas.js";

/**
 * Upper bound for a compact `search_rules` answer, in characters of the larger of its model text
 * and its structured JSON (section 9). The practice test saw agents fail on answers of 51 000
 * characters and more; 30 000 keeps 40 % below the smallest of them (roughly 8 000–10 000 tokens
 * of marked-up text, within the 25 000-token default of common MCP clients). Ten bundles with
 * 300-character quotes and a shared relation need about 24 000 (test/mcp/search-compact.test.ts),
 * so the default `limit: 10` fits; longer quotes or a higher `limit` drop the last bundles.
 */
export const SEARCH_COMPACT_MAX_CHARS = 30_000;

/**
 * Characters of a title in `related`, the ellipsis included. Mail subjects, attachment names and
 * entity paths are foreign text of up to 3200 characters, and the model text frames every sentence
 * of it, so a title of short sentences grows several times over; 120 keeps a common subject whole.
 */
export const RELATED_TITLE_CHARS = 120;

const ELLIPSIS = "…";

/** `text` cut to at most `max` code points, the last one an ellipsis when anything was cut. */
function cut(text: string, max: number): string {
  const points = Array.from(text);
  if (points.length <= max) return text;
  return max === 0 ? "" : `${points.slice(0, max - 1).join("")}${ELLIPSIS}`;
}

/** The text the size cap may cut: a rule head's quote, a passage head's text (D404). */
function headText(head: AnyHead): string {
  return isPassageHead(head) ? head.text : head.source.quote;
}

/** How much of the first bundle stays when it alone is over the cap; `Infinity` keeps everything. */
interface FirstCut {
  /** Group refs kept, counted across its groups in their fixed order. */
  refs: number;
  /** Code points of the head quote kept. */
  quote: number;
}

const WHOLE: FirstCut = { refs: Infinity, quote: Infinity };

function compactGroups(bundle: Bundle, limit: number): CompactGroup[] {
  let left = limit;
  return bundle.groups
    .filter((g) => g.kind !== "source")
    .map((g) => {
      const entries = g.entries.slice(0, Math.max(0, left));
      left -= entries.length;
      const proposed = entries.filter((e) => !("redacted" in e) && e.proposed).map((e) => e.ref);
      const adopted = entries.filter((e) => !("redacted" in e) && e.auto_adopted === true).map((e) => e.ref);
      return {
        kind: g.kind,
        count: g.count,
        refs: entries.map((e) => e.ref),
        ...(proposed.length === 0 ? {} : { proposed_refs: proposed }),
        ...(adopted.length === 0 ? {} : { auto_adopted_refs: adopted }),
      };
    });
}

function compactBundle(bundle: Bundle, related: Map<string, RelatedEntry>, first: FirstCut): CompactBundle {
  const { head } = bundle;
  const groups = compactGroups(bundle, first.refs);
  const entries = new Map(bundle.groups.flatMap((g) => g.entries.map((e) => [e.ref, e] as const)));
  for (const ref of groups.flatMap((g) => g.refs)) {
    const entry = entries.get(ref);
    if (entry !== undefined && !("redacted" in entry) && !related.has(ref)) related.set(ref, { ref, kind: entry.kind, date: entry.date, title: cut(entry.title, RELATED_TITLE_CHARS) });
  }
  const text = Number.isFinite(first.quote) ? cut(headText(head), first.quote) : headText(head);
  if (isPassageHead(head)) {
    return {
      head: {
        ref: head.ref,
        kind: head.kind,
        scope: head.scope,
        title: head.title,
        heading_path: head.heading_path,
        text,
        date: head.date,
        source: head.source,
        freshness: head.freshness,
        coverage: head.coverage,
        why_found: buildWhy(head.found_via, null),
      },
      groups,
      line: bundle.line,
    };
  }
  return {
    head: {
      ref: head.ref,
      kind: head.kind,
      status: head.status,
      adoption: head.adoption,
      scope: head.scope,
      title: head.title,
      quote: text,
      date: head.date,
      valid_from: head.valid_from,
      valid_until: head.valid_until,
      expires_on: head.expires_on,
      recheck: head.recheck,
      source: {
        kind: head.source.kind,
        id: head.source.id,
        timestamp: head.source.timestamp,
        link: head.source.link,
        ...(head.source.redacted === undefined ? {} : { redacted: head.source.redacted }),
        ...(head.source.mediated === true ? { mediated: true as const } : {}),
      },
      coverage: head.coverage,
      ...(head.evidence.sources > 1 ? { evidence: head.evidence } : {}),
      trust: head.trust,
      why_found: buildWhy(head.found_via, null),
      ...(head.weak === true ? { weak: true as const } : {}),
    },
    groups,
    line: bundle.line,
  };
}

function refCount(bundle: Bundle): number {
  return bundle.groups.filter((g) => g.kind !== "source").reduce((sum, g) => sum + g.entries.length, 0);
}

/** The compact form of the first `keep` bundles, the first one cut by `first`; `related` holds only what they name. */
function compactOf(full: SearchResponse, keep: number, first: FirstCut = WHOLE): CompactSearchResponse {
  const related = new Map<string, RelatedEntry>();
  const bundles = full.bundles.slice(0, keep).map((b, i) => compactBundle(b, related, i === 0 ? first : WHOLE));
  const omitted = full.bundles.length - bundles.length;
  const [lead] = full.bundles;
  const omittedRefs = lead === undefined || !Number.isFinite(first.refs) ? 0 : Math.max(0, refCount(lead) - first.refs);
  const kept = bundles[0]?.head;
  const quoteCut = lead !== undefined && kept !== undefined && ("quote" in kept ? kept.quote : kept.text) !== headText(lead.head);
  const truncated =
    omitted === 0 && omittedRefs === 0 && !quoteCut
      ? null
      : { omitted, ...(omittedRefs === 0 ? {} : { omitted_refs: omittedRefs }), ...(quoteCut ? { quote_cut: true as const } : {}) };
  return {
    coverage: full.coverage,
    not_connected: full.not_connected,
    live: full.live,
    search_id: full.search_id,
    scopes: full.scopes,
    stages: full.stages,
    query: { terms: full.query.terms },
    bundles,
    related: [...related.values()],
    abstained: full.abstained,
    truncated,
  };
}

interface Fitted<T> {
  x: number;
  value: T;
  fits: boolean;
}

/**
 * The largest `x` in `[lo, hi]` whose answer fits, by binary search over a size that grows with
 * `x`; `lo` with `fits: false` when none does. About log2(hi − lo) + 1 renders, never one per step.
 */
export function largestFitting<T>(lo: number, hi: number, render: (x: number) => T, fits: (value: T) => boolean): Fitted<T> {
  let best: Fitted<T> | null = null;
  let worst: Fitted<T> | null = null;
  let low = lo;
  let high = hi;
  while (low <= high) {
    const x: number = high === hi && best === null && worst === null ? hi : Math.floor((low + high) / 2);
    const value = render(x);
    if (fits(value)) {
      best = { x, value, fits: true };
      low = x + 1;
    } else {
      if (x === lo) worst = { x, value, fits: false };
      high = x - 1;
    }
  }
  return best ?? worst ?? { x: lo, value: render(lo), fits: false };
}

/**
 * The answer `search_rules` sends for `detail`, within `maxChars`. `search()` counts its bundles through
 * `SearchDeps.delivered` before it assesses coverage, so the count and the answer come from this one function.
 */
export function cappedAnswer(full: SearchResponse, detail: "compact" | "full", size: (value: CompactSearchResponse | FullSearchAnswer) => number, maxChars: number = SEARCH_COMPACT_MAX_CHARS): CompactSearchResponse | FullSearchAnswer {
  return detail === "full" ? cappedFull(full, size, maxChars) : compactResponse(full, size, maxChars);
}

/**
 * The full answer within `maxChars`: whole bundles are dropped from the end and counted in
 * `truncated.omitted`. A first bundle over the cap alone leaves none; `read_rule` reads it.
 */
export function cappedFull(full: SearchResponse, size: (value: FullSearchAnswer) => number, maxChars: number = SEARCH_COMPACT_MAX_CHARS): FullSearchAnswer {
  const render = (keep: number): FullSearchAnswer => ({ ...full, bundles: full.bundles.slice(0, keep), truncated: keep === full.bundles.length ? null : { omitted: full.bundles.length - keep } });
  const fits = (value: FullSearchAnswer): boolean => size(value) <= maxChars;
  if (fits(render(full.bundles.length))) return render(full.bundles.length);
  const fitted = largestFitting(1, full.bundles.length, render, fits);
  return fitted.fits ? fitted.value : render(0);
}

/**
 * The compact answer within `maxChars` as `size` measures it, in this order until it fits: whole
 * bundles are dropped from the end (`truncated.omitted`); when the first bundle alone is over, its
 * group refs are dropped from the end of its last group (`truncated.omitted_refs`), then its quote
 * is cut with an ellipsis (`truncated.quote_cut`). Titles in `related` are always cut to
 * {@link RELATED_TITLE_CHARS}. The first head stays, so a non-empty search never answers empty;
 * statement (≤ 500 characters) and `line` are never cut, because the line repeats the statement
 * and the model text marks it human-confirmed only while both agree. Each step is a binary search,
 * so a search with `limit: 50` renders about 25 times, not once per dropped bundle.
 */
export function compactResponse(
  full: SearchResponse,
  size: (value: CompactSearchResponse) => number,
  maxChars: number = SEARCH_COMPACT_MAX_CHARS,
): CompactSearchResponse {
  const fits = (value: CompactSearchResponse): boolean => size(value) <= maxChars;
  const [lead] = full.bundles;
  if (lead === undefined) return compactOf(full, 0);
  let fitted = largestFitting(1, full.bundles.length, (keep) => compactOf(full, keep), fits);
  const refs = refCount(lead);
  if (!fitted.fits && refs > 0) fitted = largestFitting(0, refs - 1, (r) => compactOf(full, 1, { refs: r, quote: Infinity }), fits);
  const quote = Array.from(headText(lead.head)).length;
  if (!fitted.fits && quote > 0) fitted = largestFitting(0, quote - 1, (q) => compactOf(full, 1, { refs: 0, quote: q }), fits);
  return fitted.value;
}
