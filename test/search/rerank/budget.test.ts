import { describe, expect, it } from "vitest";
import { cappedAsAgent, monthIn, recordUsage, spentByAgentsThisMonthUsd, spentByGrantThisMonthUsd, spentPerGrantThisMonthUsd, spentThisMonthUsd } from "../../../src/search/rerank/budget.js";
import { closeStores, openStores, tempDir } from "../../support/db.js";

const ZONE = "Europe/Berlin";

describe("monthIn", () => {
  it("uses the calendar month of the zone at the year end", () => {
    expect(monthIn(ZONE, new Date("2026-12-31T22:59:59Z"))).toBe("2026-12");
    expect(monthIn(ZONE, new Date("2026-12-31T23:30:00Z"))).toBe("2027-01");
    expect(monthIn("UTC", new Date("2026-12-31T23:30:00Z"))).toBe("2026-12");
  });

  it("follows the DST change: end of March is CEST (UTC+2), end of October CET (UTC+1)", () => {
    expect(monthIn(ZONE, new Date("2026-03-31T21:59:59Z"))).toBe("2026-03");
    expect(monthIn(ZONE, new Date("2026-03-31T22:00:00Z"))).toBe("2026-04");
    expect(monthIn(ZONE, new Date("2026-10-31T22:59:59Z"))).toBe("2026-10");
    expect(monthIn(ZONE, new Date("2026-10-31T23:00:00Z"))).toBe("2026-11");
  });
});

describe("recordUsage and spentThisMonthUsd", () => {
  const entry = (now: Date, inputTokens: number | null, scope = "acme", grantId = "service:1") => ({
    now,
    zone: ZONE,
    provider: "typesafe" as const,
    model: "jev-1.14.0" as const,
    scope,
    grantId,
    calls: 1,
    unmeteredCalls: inputTokens === null ? 1 : 0,
    inputTokens: inputTokens ?? 0,
    outputTokens: inputTokens === null ? 0 : 3,
  });

  it("sums calls, tokens and exact nano-USD per month, provider, model and scope", () => {
    const stores = openStores(tempDir());
    const now = new Date("2026-11-05T12:00:00Z");
    recordUsage(stores.ops, entry(now, 1000));
    recordUsage(stores.ops, entry(now, 2345));
    recordUsage(stores.ops, entry(now, null));
    recordUsage(stores.ops, entry(now, 10, "beta"));
    const rows = stores.ops.db.prepare("SELECT * FROM ai_usage ORDER BY scope").all();
    expect(rows).toEqual([
      { month: "2026-11", provider: "typesafe", model: "jev-1.14.0", scope: "acme", grant_id: "service:1", calls: 3, unmetered_calls: 1, input_tokens: 3345, output_tokens: 6, cost_nusd: 3345 * 42, updated_at: now.toISOString() },
      { month: "2026-11", provider: "typesafe", model: "jev-1.14.0", scope: "beta", grant_id: "service:1", calls: 1, unmetered_calls: 0, input_tokens: 10, output_tokens: 3, cost_nusd: 420, updated_at: now.toISOString() },
    ]);
    expect(spentThisMonthUsd(stores.ops, now, ZONE)).toBe((3355 * 42) / 1e9);
    expect(spentThisMonthUsd(stores.ops, new Date("2026-12-01T00:00:00Z"), ZONE)).toBe(0);
    closeStores(stores);
  });

  it("keeps one row per grant and sums a grant over its scopes, this month only", () => {
    const stores = openStores(tempDir());
    const now = new Date("2026-11-05T12:00:00Z");
    recordUsage(stores.ops, entry(now, 1000, "acme", "service:1"));
    recordUsage(stores.ops, entry(now, 2000, "beta", "service:1"));
    recordUsage(stores.ops, entry(now, 4000, "acme", "service:2"));
    recordUsage(stores.ops, entry(new Date("2026-10-05T12:00:00Z"), 8000, "acme", "service:1"));
    expect(spentByGrantThisMonthUsd(stores.ops, now, ZONE, "service:1")).toBe((3000 * 42) / 1e9);
    expect(spentByGrantThisMonthUsd(stores.ops, now, ZONE, "service:2")).toBe((4000 * 42) / 1e9);
    expect(spentByGrantThisMonthUsd(stores.ops, now, ZONE, "service:3")).toBe(0);
    expect(spentThisMonthUsd(stores.ops, now, ZONE)).toBe((7000 * 42) / 1e9);
    expect(spentPerGrantThisMonthUsd(stores.ops, now, ZONE)).toEqual([
      { grant_id: "service:2", usd: (4000 * 42) / 1e9 },
      { grant_id: "service:1", usd: (3000 * 42) / 1e9 },
    ]);
    closeStores(stores);
  });

  it("sums the agent grants of this month together; an unknown kind counts as an agent, persons, services and no grant do not (D435)", () => {
    const stores = openStores(tempDir());
    const now = new Date("2026-11-05T12:00:00Z");
    recordUsage(stores.ops, entry(now, 1000, "acme", "agent:3"));
    recordUsage(stores.ops, entry(now, 2000, "beta", "agent:4"));
    recordUsage(stores.ops, entry(now, 4000, "acme", "robot:5"));
    recordUsage(stores.ops, entry(now, 8000, "acme", "person:1"));
    recordUsage(stores.ops, entry(now, 16000, "acme", "service:quality"));
    recordUsage(stores.ops, entry(now, 32000, "acme", ""));
    recordUsage(stores.ops, entry(new Date("2026-10-05T12:00:00Z"), 64000, "acme", "agent:3"));
    expect(spentByAgentsThisMonthUsd(stores.ops, now, ZONE)).toBe((7000 * 42) / 1e9);
    closeStores(stores);
  });

  it("caps every grant id as an agent's but person:… and service:…, also one without a colon or an empty one (fail closed, D435)", () => {
    const ids = ["agent:3", "robot:5", "person:1", "service:2", "service:quality", "person", "service", "agent", "", "Person:1", " person:1"];
    expect(ids.map(cappedAsAgent)).toEqual([true, true, false, false, false, true, true, true, true, true, true]);
  });

  it("usage from before the grant column belongs to no grant in the list", () => {
    const stores = openStores(tempDir());
    const now = new Date("2026-11-05T12:00:00Z");
    recordUsage(stores.ops, entry(now, 1000, "acme", ""));
    expect(spentThisMonthUsd(stores.ops, now, ZONE)).toBe((1000 * 42) / 1e9);
    expect(spentPerGrantThisMonthUsd(stores.ops, now, ZONE)).toEqual([]);
    closeStores(stores);
  });

  it("books a call in the zone's month and reaches a cap exactly", () => {
    const stores = openStores(tempDir());
    const newYear = new Date("2026-12-31T23:30:00Z");
    recordUsage(stores.ops, entry(newYear, 119_047_620));
    expect(stores.ops.db.prepare("SELECT month FROM ai_usage").get()).toEqual({ month: "2027-01" });
    expect(spentThisMonthUsd(stores.ops, newYear, ZONE)).toBe(5.00000004);
    expect(spentThisMonthUsd(stores.ops, newYear, "UTC")).toBe(0);
    closeStores(stores);
  });

  it("refuses token counts that are not non-negative integers", () => {
    const stores = openStores(tempDir());
    const now = new Date("2026-11-05T12:00:00Z");
    expect(() => {
      recordUsage(stores.ops, entry(now, -1));
    }).toThrow(/non-negative/);
    expect(() => {
      recordUsage(stores.ops, entry(now, 1.5));
    }).toThrow(/non-negative/);
    expect(() => {
      recordUsage(stores.ops, { ...entry(now, 1), calls: 2.5 });
    }).toThrow(/calls must be a non-negative/);
    expect(() => {
      recordUsage(stores.ops, { ...entry(now, 1), calls: 1, unmeteredCalls: 2 });
    }).toThrow(/must not exceed calls/);
    closeStores(stores);
  });

  it("the trigger refuses lower counters and deletes", () => {
    const stores = openStores(tempDir());
    recordUsage(stores.ops, entry(new Date("2026-11-05T12:00:00Z"), 100));
    for (const column of ["calls", "unmetered_calls", "input_tokens", "output_tokens", "cost_nusd"]) {
      expect(() => stores.ops.db.prepare(`UPDATE ai_usage SET ${column} = ${column} - 1`).run(), column).toThrow(/append-only|CHECK/);
    }
    expect(() => stores.ops.db.prepare("DELETE FROM ai_usage").run()).toThrow(/append-only/);
    expect(() => stores.ops.db.prepare("UPDATE ai_usage SET calls = calls + 1").run()).not.toThrow();
    closeStores(stores);
  });
});
