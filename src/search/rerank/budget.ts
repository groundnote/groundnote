import type { GrantKind, OpsStore } from "../../db/ops-store.js";
import { JEV_MODELS, type JevModel } from "./jev-client.js";

/**
 * The only writer of `ai_usage` (docs/search/stages-b-c.md §6.2). The month is the calendar month
 * in the instance zone, because the cap is a monthly bill as the operator reads it; timestamps
 * stay UTC.
 */

const NANO_PER_USD = 1e9;

/** "YYYY-MM" of `now` in `zone` (2026-12-31T23:30Z is 2027-01 in Europe/Berlin). */
export function monthIn(zone: string, now: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit" }).formatToParts(now);
  const year = parts.find((p) => p.type === "year")?.value;
  const month = parts.find((p) => p.type === "month")?.value;
  if (year === undefined || month === undefined) throw new Error(`cannot format a month in ${zone}`);
  return `${year}-${month}`;
}

/** Spent this month over every provider, model and scope; read by stage c and `doctor`. */
export function spentThisMonthUsd(ops: OpsStore, now: Date, zone: string): number {
  const row = ops.db.prepare("SELECT coalesce(sum(cost_nusd), 0) AS nusd FROM ai_usage WHERE month = ?").get(monthIn(zone, now)) as { nusd: number };
  return row.nusd / NANO_PER_USD;
}

/** Spent this month by one grant over every scope; usage from before ops migration 0007 belongs to no grant. */
export function spentByGrantThisMonthUsd(ops: OpsStore, now: Date, zone: string, grantId: string): number {
  const row = ops.db.prepare("SELECT coalesce(sum(cost_nusd), 0) AS nusd FROM ai_usage WHERE month = ? AND grant_id = ?").get(monthIn(zone, now), grantId) as { nusd: number };
  return row.nusd / NANO_PER_USD;
}

/**
 * Whether stage c holds a search of `kind` to `monthly_cap_usd_agents` (D435): every kind but person and
 * service, so a kind added later is capped like an agent until it is decided otherwise (fail closed, as G4).
 */
export function cappedAsAgent(kind: GrantKind): boolean {
  return kind !== "person" && kind !== "service";
}

/**
 * Whether usage under `grantId` counts for the agents' cap. `ai_usage` keeps only the id, and an id is
 * `<kind>:<seq>` (`OpsStore.createGrant`; id and kind of a grant never change), as are the ids of the
 * service's own JEV uses (`service:quality`): the prefix is the kind. Any prefix but `person:` and
 * `service:` counts, as {@link cappedAsAgent}; `''` (usage from before ops migration 0007) is no grant.
 */
export function agentUsage(grantId: string): boolean {
  return grantId !== "" && !grantId.startsWith("person:") && !grantId.startsWith("service:");
}

/** Spent this month by all agent grants together ({@link agentUsage}); read by stage c and by `GET /ops/status` for `doctor`. */
export function spentByAgentsThisMonthUsd(ops: OpsStore, now: Date, zone: string): number {
  const row = ops.db
    .prepare("SELECT coalesce(sum(cost_nusd), 0) AS nusd FROM ai_usage WHERE month = ? AND grant_id <> '' AND grant_id NOT GLOB 'person:*' AND grant_id NOT GLOB 'service:*'")
    .get(monthIn(zone, now)) as { nusd: number };
  return row.nusd / NANO_PER_USD;
}

/** What each grant spent this month, the most first; read by `GET /ops/status` for `doctor`. */
export function spentPerGrantThisMonthUsd(ops: OpsStore, now: Date, zone: string): { grant_id: string; usd: number }[] {
  const rows = ops.db
    .prepare("SELECT grant_id, sum(cost_nusd) AS nusd FROM ai_usage WHERE month = ? AND grant_id <> '' GROUP BY grant_id ORDER BY nusd DESC, grant_id")
    .all(monthIn(zone, now)) as { grant_id: string; nusd: number }[];
  return rows.map((row) => ({ grant_id: row.grant_id, usd: row.nusd / NANO_PER_USD }));
}

export interface UsageEntry {
  now: Date;
  zone: string;
  provider: "typesafe";
  model: JevModel;
  scope: string;
  /** The grant that searched. */
  grantId: string;
  /** HTTP requests sent; a retry after 429/529 is a request of its own. */
  calls: number;
  /** Requests without reported usage (timeout, network, HTTP error, invalid answer). */
  unmeteredCalls: number;
  /** Reported input tokens plus the estimate for every unmetered request (jev-client `estimatedInputTokens`). */
  inputTokens: number;
  outputTokens: number;
}

function count(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
  return value;
}

/** One validated and priced increment of an `ai_usage` row; what {@link writeUsage} adds. */
export interface UsageRow {
  month: string;
  provider: UsageEntry["provider"];
  model: JevModel;
  scope: string;
  grantId: string;
  calls: number;
  unmeteredCalls: number;
  inputTokens: number;
  outputTokens: number;
  costNusd: number;
  updatedAt: string;
}

export function usageRow(entry: UsageEntry): UsageRow {
  const calls = count(entry.calls, "calls");
  const unmetered = count(entry.unmeteredCalls, "unmeteredCalls");
  if (unmetered > calls) throw new Error("unmeteredCalls must not exceed calls");
  const input = count(entry.inputTokens, "inputTokens");
  const output = count(entry.outputTokens, "outputTokens");
  const cost = input * JEV_MODELS[entry.model].nanoUsdPerInputToken;
  if (!Number.isSafeInteger(cost)) throw new Error("cost exceeds the exact integer range");
  return {
    month: monthIn(entry.zone, entry.now),
    provider: entry.provider,
    model: entry.model,
    scope: entry.scope,
    grantId: entry.grantId,
    calls,
    unmeteredCalls: unmetered,
    inputTokens: input,
    outputTokens: output,
    costNusd: cost,
    updatedAt: entry.now.toISOString(),
  };
}

/** The key of the `ai_usage` row an increment adds to. */
export function usageKey(row: UsageRow): string {
  return JSON.stringify([row.month, row.provider, row.model, row.scope, row.grantId]);
}

/** Two increments of the same row as one; `b` is the later. */
export function mergeUsage(a: UsageRow, b: UsageRow): UsageRow {
  return {
    ...b,
    calls: a.calls + b.calls,
    unmeteredCalls: a.unmeteredCalls + b.unmeteredCalls,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    costNusd: a.costNusd + b.costNusd,
  };
}

/** USD of increments not yet written that fall into the month of `now` in `zone`; with `of`, of the grants it admits only. */
export function unbookedUsd(rows: Iterable<UsageRow>, now: Date, zone: string, of?: (grantId: string) => boolean): number {
  const month = monthIn(zone, now);
  let nusd = 0;
  for (const row of rows) if (row.month === month && (of === undefined || of(row.grantId))) nusd += row.costNusd;
  return nusd / NANO_PER_USD;
}

export function writeUsage(ops: OpsStore, row: UsageRow): void {
  ops.db
    .prepare(
      `INSERT INTO ai_usage (month, provider, model, scope, grant_id, calls, unmetered_calls, input_tokens, output_tokens, cost_nusd, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (month, provider, model, scope, grant_id) DO UPDATE SET
         calls = calls + excluded.calls, unmetered_calls = unmetered_calls + excluded.unmetered_calls,
         input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens,
         cost_nusd = cost_nusd + excluded.cost_nusd, updated_at = excluded.updated_at`,
    )
    .run(row.month, row.provider, row.model, row.scope, row.grantId, row.calls, row.unmeteredCalls, row.inputTokens, row.outputTokens, row.costNusd, row.updatedAt);
}

export function recordUsage(ops: OpsStore, entry: UsageEntry): void {
  writeUsage(ops, usageRow(entry));
}
