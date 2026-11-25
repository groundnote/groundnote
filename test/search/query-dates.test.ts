import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { dateWeight, QUERY_DATE_FACTOR, queryWindows } from "../../src/search/query-dates.js";
import { closeStores, type Stores } from "../support/db.js";
import { addRule, run, searchScopes } from "./support.js";

describe("queryWindows (§7.4 date of the query)", () => {
  const today = "2026-11-05";

  it("reads a German and an English day, numeric and ISO days", () => {
    expect(queryWindows("Kontostand am 16. Oktober 2026?", today)).toEqual([{ from: "2026-10-16", to: "2026-10-17" }]);
    expect(queryWindows("balance on October 16th", today)).toEqual([{ from: "2026-10-16", to: "2026-10-17" }]);
    expect(queryWindows("Termin am 3.11.", today)).toEqual([{ from: "2026-11-03", to: "2026-11-04" }]);
    expect(queryWindows("Termin am 03.11.25", today)).toEqual([{ from: "2025-11-03", to: "2025-11-04" }]);
    expect(queryWindows("seit 2026-02-28 offen", today)).toEqual([{ from: "2026-02-28", to: "2026-03-01" }]);
  });

  it("takes a day or month without a year as the latest one not after the target day", () => {
    expect(queryWindows("am 24. Dezember", today)).toEqual([{ from: "2025-12-24", to: "2025-12-25" }]);
    expect(queryWindows("am 5. November", today)).toEqual([{ from: "2026-11-05", to: "2026-11-06" }]);
    expect(queryWindows("Anfang September", today)).toEqual([{ from: "2026-09-01", to: "2026-10-01" }]);
    expect(queryWindows("im Dezember", today)).toEqual([{ from: "2025-12-01", to: "2026-01-01" }]);
    expect(queryWindows("im Dezember 2026", today)).toEqual([{ from: "2026-12-01", to: "2027-01-01" }]);
  });

  it("lets a named day win over a month and ignores what is no date", () => {
    expect(queryWindows("im Oktober, genau am 16. Oktober", today)).toEqual([{ from: "2026-10-16", to: "2026-10-17" }]);
    expect(queryWindows("Version 0.1.0 (36) und 1.12.2", today)).toEqual([]);
    expect(queryWindows("am 31.2.", today)).toEqual([]);
    expect(queryWindows("you may ask in mai or jun", today)).toEqual([]);
    expect(queryWindows("ohne Datum", today)).toEqual([]);
    expect(queryWindows(undefined, today)).toEqual([]);
  });
});

describe("dateWeight", () => {
  const windows = [{ from: "2026-10-16", to: "2026-10-17" }];

  it("weighs a source dated in the window by the calendar day of the zone", () => {
    expect(dateWeight("2026-10-15T23:30:00Z", "Europe/Berlin", windows)).toBe(QUERY_DATE_FACTOR);
    expect(dateWeight("2026-10-16T22:30:00Z", "Europe/Berlin", windows)).toBe(1);
    expect(dateWeight("2026-10-16T12:00:00Z", "Europe/Berlin", [])).toBe(1);
  });
});

describe("search: the date of the query orders like statements (§7.4)", () => {
  let stores: Stores;
  let acme: Db;

  afterEach(() => {
    closeStores(stores);
  });

  function threeBalances(): void {
    ({ stores, acme } = searchScopes());
    for (const saidAt of ["2026-10-14T06:00:00Z", "2026-10-15T06:00:00Z", "2026-10-16T06:00:00Z"]) {
      addRule(acme, { status: "proposed", statement: "Der Kontostand des Girokontos wurde gemeldet.", keywords: ["kontostand", "girokonto"], saidAt });
    }
  }

  it("puts the statement of the named day first", async () => {
    threeBalances();
    const res = await run(stores, { scopes: ["acme"], text: "Kontostand Girokonto am 16. Oktober", include_proposals: true });
    expect(res.bundles.map((b) => b.head.date)).toEqual(["2026-10-16T06:00:00Z", "2026-10-14T06:00:00Z", "2026-10-15T06:00:00Z"]);
  });

  it("keeps the order of the stages without a date in the query", async () => {
    threeBalances();
    const res = await run(stores, { scopes: ["acme"], text: "Kontostand Girokonto", include_proposals: true });
    expect(res.bundles.map((b) => b.head.date)).toEqual(["2026-10-14T06:00:00Z", "2026-10-15T06:00:00Z", "2026-10-16T06:00:00Z"]);
  });
});
