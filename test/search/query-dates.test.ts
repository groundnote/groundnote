import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { jsonLogger } from "../../src/log.js";
import { dateWeight, QUERY_DATE_FACTOR, queryWindows } from "../../src/search/query-dates.js";
import { SemanticStage } from "../../src/search/semantic/stage-b.js";
import { textSha256 } from "../../src/search/semantic/text.js";
import { missingVectors, writeVectors } from "../../src/search/semantic/vector-store.js";
import { closeStores, NOW, type Stores } from "../support/db.js";
import { FAKE_SPEC, FakeEmbedder, fakeHandle } from "./semantic/fake-embedder.js";
import { addRule, run, searchScopes, SETTINGS } from "./support.js";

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

  it("reads ordinals, `of`, a dot without space, a time after an ISO day and a decomposed umlaut", () => {
    expect(queryWindows("the 16th of October", today)).toEqual([{ from: "2026-10-16", to: "2026-10-17" }]);
    expect(queryWindows("on the 1st of may", today)).toEqual([{ from: "2026-05-01", to: "2026-05-02" }]);
    expect(queryWindows("am 16.Oktober", today)).toEqual([{ from: "2026-10-16", to: "2026-10-17" }]);
    expect(queryWindows("seit 2026-10-16T08:00", today)).toEqual([{ from: "2026-10-16", to: "2026-10-17" }]);
    expect(queryWindows("im Ma\u0308rz", today)).toEqual([{ from: "2026-03-01", to: "2026-04-01" }]);
    expect(queryWindows("im Mai", today)).toEqual([{ from: "2026-05-01", to: "2026-06-01" }]);
  });

  it("reads two-digit years and 29 February as the latest one not after the target day", () => {
    expect(queryWindows("am 16.10.99", today)).toEqual([{ from: "1999-10-16", to: "1999-10-17" }]);
    expect(queryWindows("am 29.02.", today)).toEqual([{ from: "2024-02-29", to: "2024-03-01" }]);
  });

  it("lets a named day win over a month and ignores what is no date", () => {
    expect(queryWindows("im Oktober, genau am 16. Oktober", today)).toEqual([{ from: "2026-10-16", to: "2026-10-17" }]);
    expect(queryWindows("Version 0.1.0 (36) und 1.12.2", today)).toEqual([]);
    expect(queryWindows("am 31.2.", today)).toEqual([]);
    expect(queryWindows("you may ask in jun or sept", today)).toEqual([]);
    expect(queryWindows("commit 3dec, 3mai", today)).toEqual([]);
    expect(queryWindows("Version 0.1.0, Termin 16 Oct 10:00", today)).toEqual([{ from: "2026-10-16", to: "2026-10-17" }]);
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

  it("weighs the RRF order when stage b ran, and leaves rank.rrf unweighted", async () => {
    threeBalances();
    const embedder = new FakeEmbedder(FAKE_SPEC);
    writeVectors(
      acme,
      missingVectors(acme, FAKE_SPEC).map((m) => ({ seq: m.seq, version: m.version, model: FAKE_SPEC.id, dims: FAKE_SPEC.dims, textSha256: textSha256(m.text), vector: embedder.vector(m.text) })),
      NOW,
    );
    const handle = fakeHandle(embedder);
    await handle.ready;
    const b = new SemanticStage({ handle, allowed: () => true, monotonic: () => performance.now(), log: jsonLogger(() => undefined) });
    const body = { scopes: ["acme"], include_proposals: true };
    const plain = await run(stores, { ...body, text: "Kontostand Girokonto" }, NOW, SETTINGS, { b, c: null });
    const dated = await run(stores, { ...body, text: "Kontostand Girokonto am 16. Oktober" }, NOW, SETTINGS, { b, c: null });
    expect(dated.stages.b.state).toBe("ran");
    expect(plain.bundles[0]?.head.date).not.toBe("2026-10-16T06:00:00Z");
    expect(dated.bundles[0]?.head.date).toBe("2026-10-16T06:00:00Z");
    const rrf = dated.bundles.map((bundle) => bundle.head.rank.rrf ?? -1);
    // the lifted head keeps its own RRF value, below one it was put ahead of
    expect(Math.max(...rrf.slice(1))).toBeGreaterThan(rrf[0] ?? Infinity);
  });

  it("reads a day without a year against `as_of`", async () => {
    ({ stores, acme } = searchScopes());
    for (const saidAt of ["2025-10-16T06:00:00Z", "2026-10-15T06:00:00Z", "2026-10-16T06:00:00Z"]) {
      addRule(acme, { status: "proposed", statement: "Der Kontostand des Girokontos wurde gemeldet.", keywords: ["kontostand", "girokonto"], saidAt, validFrom: "2025-01-01" });
    }
    const body = { scopes: ["acme"], text: "Kontostand Girokonto am 16. Oktober", include_proposals: true };
    expect((await run(stores, body)).bundles[0]?.head.date).toBe("2026-10-16T06:00:00Z");
    expect((await run(stores, { ...body, as_of: "2025-12-01" })).bundles[0]?.head.date).toBe("2025-10-16T06:00:00Z");
  });
});
