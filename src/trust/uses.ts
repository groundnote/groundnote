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
  const first = new Date(Date.parse(`${dayInZone(now, zone)}T00:00:00Z`) - (days - 1) * MS_PER_DAY).toISOString().slice(0, 10);
  const rows = db
    .prepare(
      `SELECT DISTINCT l.grant_id, l.at, ${BARE} AS bare FROM search_log l, json_each(l.refs) r
        WHERE l.channel IN ('mcp', 'api') AND l.outcome = 200 AND l.operation IN (SELECT value FROM json_each(@operations))
          AND l.at >= @since AND l.at <= @now
          AND ${BARE} IN (SELECT 'rule/' || value FROM json_each(@ids))`,
    )
    .all({ operations: JSON.stringify(USE_OPERATIONS), since: startOfDayInZone(first, zone).toISOString(), now: now.toISOString(), ids: JSON.stringify(ruleIds) }) as {
    grant_id: string;
    at: string;
    bare: string;
  }[];
  const pairs = new Map<string, Set<string>>(ruleIds.map((id) => [id, new Set<string>()]));
  for (const row of rows) pairs.get(row.bare.slice("rule/".length))?.add(`${row.grant_id} ${dayInZone(new Date(row.at), zone)}`);
  return new Map([...pairs].map(([id, uses]) => [id, uses.size]));
}
