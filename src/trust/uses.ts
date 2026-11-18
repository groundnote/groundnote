import type { Db } from "../db/connection.js";
import { dayInZone, startOfDayInZone } from "../domain/time.js";

/** The operations whose 200 rows on `mcp` or `api` count as a use of the rules in their `refs` (§17.7). */
const USE_OPERATIONS = ["search", "read_rule", "provenance"] as const;
const MS_PER_DAY = 86_400_000;
/** A ref without its version: `rule/<id>@<n>` → `rule/<id>`. */
const BARE = "CASE WHEN instr(r.value, '@') > 0 THEN substr(r.value, 1, instr(r.value, '@') - 1) ELSE r.value END";

/**
 * Uses of one rule in the `days` zone days up to `now` (§17.7): distinct pairs of grant and zone day among the scope
 * file's `search_log` rows with channel `mcp` or `api`, outcome 200 and a use operation whose `refs` name the rule.
 * Counted on reading, stored nowhere; the approval channel, `proactive` and `task` are no use.
 */
export function usesOf(db: Db, ruleId: string, now: Date, zone: string, days = 7): number {
  return usesOfRules(db, [ruleId], now, zone, days).get(ruleId) ?? 0;
}

/**
 * {@link usesOf} for many rules in one read of `search_log`, as a list page needs it (the asks page, V3a-2): each ref is
 * cut at its `@`, so `rule/<id>` and `rule/<id>@<n>` both name the rule. Every rule asked for has an entry, 0 without use.
 */
export function usesOfRules(db: Db, ruleIds: readonly string[], now: Date, zone: string, days = 7): Map<string, number> {
  const counted = useCounts(db, now, zone, days, ruleIds);
  return new Map(ruleIds.map((id) => [id, counted.get(id)?.days ?? 0]));
}

/** The uses of a rule in the window (§17.7, V4): use pairs (grant, zone day) and distinct grants. */
export interface RuleUses {
  days: number;
  grants: number;
}

/** The start of each of the `days` zone days up to `now`, oldest first: where every use count starts, and its day bounds. */
function dayStarts(now: Date, zone: string, days: number): Date[] {
  const today = Date.parse(`${dayInZone(now, zone)}T00:00:00Z`);
  return Array.from({ length: days }, (_, i) => startOfDayInZone(new Date(today - (days - 1 - i) * MS_PER_DAY).toISOString().slice(0, 10), zone));
}

/** The first instant of the `days` zone days up to `now`. */
export function useWindowStart(now: Date, zone: string, days = 7): Date {
  const [first] = dayStarts(now, zone, days);
  if (first === undefined) throw new Error("a use window has at least one day");
  return first;
}

/** {@link usesOf} for every rule of the scope file with at least one use, in one read; the weekly list orders by it. */
export function usesInScope(db: Db, now: Date, zone: string, days = 7): Map<string, RuleUses> {
  return useCounts(db, now, zone, days, null);
}

/**
 * Use pairs and grants per rule id, for the rules named or, with `null`, for every rule used in the window, counted in
 * SQL (S1 of the V4 security review): each row's zone day is the index of the day bound it falls in, the bounds are
 * computed here once, so no row of `search_log` is read into JavaScript.
 */
function useCounts(db: Db, now: Date, zone: string, days: number, ruleIds: readonly string[] | null): Map<string, RuleUses> {
  const starts = dayStarts(now, zone, days).map((start) => start.toISOString());
  const rows = db
    .prepare(
      `WITH bounds(day, start, stop) AS (
         -- today's bound has no next start; \`l.at <= @now\` ends it
         SELECT b.key, b.value, coalesce(json_extract(@starts, '$[' || (b.key + 1) || ']'), '9999-12-31T23:59:59.999Z') FROM json_each(@starts) b),
       pairs AS (
         SELECT DISTINCT l.grant_id, d.day, ${BARE} AS bare
           FROM search_log l JOIN bounds d ON l.at >= d.start AND l.at < d.stop, json_each(l.refs) r
          WHERE l.channel IN ('mcp', 'api') AND l.outcome = 200 AND l.operation IN (SELECT value FROM json_each(@operations))
            AND l.at >= @since AND l.at <= @now AND r.value LIKE 'rule/%'
            AND (@ids IS NULL OR ${BARE} IN (SELECT 'rule/' || value FROM json_each(@ids))))
       SELECT substr(bare, 6) AS id, count(*) AS days, count(DISTINCT grant_id) AS grants FROM pairs GROUP BY bare`,
    )
    .all({
      starts: JSON.stringify(starts),
      // The join bounds the window too; `since` keeps the planner on the index `(operation, at)` (S4).
      since: starts[0],
      now: now.toISOString(),
      operations: JSON.stringify(USE_OPERATIONS),
      ids: ruleIds === null ? null : JSON.stringify(ruleIds),
    }) as { id: string; days: number; grants: number }[];
  return new Map(rows.map((row) => [row.id, { days: row.days, grants: row.grants }]));
}
