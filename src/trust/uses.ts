import type { Db } from "../db/connection.js";
import { dayInZone, startOfDayInZone } from "../domain/time.js";

/** The operations whose 200 rows on `mcp` or `api` count as a use of the rules in their `refs` (§17.7). */
const USE_OPERATIONS = ["search", "read_rule", "provenance"] as const;
const MS_PER_DAY = 86_400_000;

/**
 * Uses of one rule in the `days` zone days up to `now` (§17.7): distinct pairs of grant and zone day among the scope
 * file's `search_log` rows with channel `mcp` or `api`, outcome 200 and a use operation whose `refs` name the rule.
 * Counted on reading, stored nowhere; the approval channel, `proactive` and `task` are no use.
 */
export function usesOf(db: Db, ruleId: string, now: Date, zone: string, days = 7): number {
  const first = new Date(Date.parse(`${dayInZone(now, zone)}T00:00:00Z`) - (days - 1) * MS_PER_DAY).toISOString().slice(0, 10);
  const rows = db
    .prepare(
      `SELECT DISTINCT l.grant_id, l.at FROM search_log l
        WHERE l.channel IN ('mcp', 'api') AND l.outcome = 200 AND l.operation IN (SELECT value FROM json_each(@operations))
          AND l.at >= @since AND l.at <= @now
          AND EXISTS (SELECT 1 FROM json_each(l.refs) r WHERE r.value = @bare OR substr(r.value, 1, length(@bare) + 1) = @bare || '@')`,
    )
    .all({ operations: JSON.stringify(USE_OPERATIONS), since: startOfDayInZone(first, zone).toISOString(), now: now.toISOString(), bare: `rule/${ruleId}` }) as {
    grant_id: string;
    at: string;
  }[];
  return new Set(rows.map((row) => `${row.grant_id} ${dayInZone(new Date(row.at), zone)}`)).size;
}
