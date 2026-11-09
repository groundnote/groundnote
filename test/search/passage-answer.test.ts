import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import type { RerankerConfig } from "../../src/config/file.js";
import { storeAndRefresh } from "../../src/decision/policy/source-refresh.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { jsonLogger } from "../../src/log.js";
import { compactResponse } from "../../src/search/compact.js";
import { storeFeedback } from "../../src/search/feedback.js";
import { jevClient } from "../../src/search/rerank/jev-client.js";
import { RerankStage } from "../../src/search/rerank/stage-c.js";
import { CompactSearchResponse, FeedbackRequest, type PassageHead } from "../../src/search/schemas.js";
import type { SearchStages } from "../../src/search/search.js";
import { annotateForeign, resultUnits } from "../../src/security/model-output.js";
import { insert, NOW } from "../support/db.js";
import { API_KEY, answerWith, FakeJev } from "./rerank/fake-jev.js";
import { addRule, run, searchScopes, SETTINGS } from "./support.js";

/** Invented page; the heading path and text are what a Notion connector would store. */
const PAGE = "notion:4a4a4a4a-1b1b-4c2c-8d3d-5e5e5e5e5e5e";
const EDITED = "2026-03-10T08:00:00.000Z";
const log = jsonLogger(() => undefined);

function world() {
  const w = searchScopes();
  const request = SourceRequest.parse({
    scope: "acme",
    source: { kind: "notion", id: PAGE, title: "Lager", occurred_at: EDITED, sender: null, link: "https://www.notion.so/lager" },
    segments: [
      { start_s: 0, speaker: null, text: "Einkauf", heading_path: ["Einkauf"] },
      { start_s: 0, speaker: null, text: "Schwarze Haken nur über den Einkauf bestellen.", heading_path: ["Einkauf"] },
      { start_s: 0, speaker: null, text: "Versand", heading_path: ["Versand"] },
      { start_s: 0, speaker: null, text: "Haken gehen mit der Spedition raus.", heading_path: ["Versand"] },
    ],
    attachments: [],
  });
  const stored = storeAndRefresh(w.acme, request, { feeder: "connector:acme-notion", now: NOW, search: SETTINGS, approval: undefined, release: undefined, log });
  if (!stored.ok) throw new Error(stored.conflict);
  return w;
}

const passageHeads = (r: Awaited<ReturnType<typeof run>>): PassageHead[] => r.bundles.flatMap((b) => (b.head.kind === "passage" ? [b.head] : []));

describe("passage heads in the answer (D404)", () => {
  it("one head per page with its text, heading path, link and an unchecked freshness; the other hit is a group", async () => {
    const w = world();
    const r = await run(w.stores, { scopes: ["acme"], text: "Haken" });
    const heads = passageHeads(r);
    expect(heads).toHaveLength(1);
    const [head] = heads;
    expect(head).toMatchObject({
      kind: "passage",
      scope: "acme",
      title: "Lager",
      link: "https://www.notion.so/lager",
      date: EDITED,
      source: { kind: "notion", id: PAGE, version: 1 },
      freshness: { state: "unchecked", edited_at: EDITED, checked_at: null, reason: "not-checked" },
    });
    expect(head?.ref).toMatch(new RegExp(`^source/${PAGE}@1#[12]$`));
    const bundle = r.bundles.find((b) => b.head.kind === "passage");
    expect(bundle?.groups.map((g) => [g.kind, g.count])).toEqual([["passage", 1]]);
    expect(bundle?.line).toMatch(/^Notion passage from 2026-03-10: Lager — with 1 more passage; unchecked, edited \d+ days ago$/);
    expect(JSON.parse(w.acme.prepare("SELECT refs FROM search_log WHERE id = ?").pluck().get(r.search_id) as string)).toContain(head?.ref);
  });

  it("an entry resting on the page is its group source, unless it heads a bundle of its own", async () => {
    const w = world();
    addRule(w.acme, { status: "confirmed", sourceId: PAGE, timestampS: null, statement: "Bestellungen gehen über den Einkauf.", keywords: ["bestellung"], quote: "Schwarze Haken nur über den Einkauf bestellen." });
    const r = await run(w.stores, { scopes: ["acme"], text: "Spedition" });
    const bundle = r.bundles.find((b) => b.head.kind === "passage");
    expect(bundle?.groups.find((g) => g.kind === "source")?.entries.map((e) => e.ref)).toEqual(["rule/acme-0001@2"]);
    const both = await run(w.stores, { scopes: ["acme"], text: "Einkauf" });
    const withRule = both.bundles.find((b) => b.head.kind === "passage");
    expect(both.bundles.some((b) => b.head.ref === "rule/acme-0001@2")).toBe(true);
    expect(withRule?.groups.some((g) => g.kind === "source")).toBe(false);
  });

  it("no passages where the request narrows to entries, or the search serves a message", async () => {
    const w = world();
    for (const narrow of [{ kinds: ["rule"] }, { as_of: "2026-03-11" }, { relation: { kind: "product", name: "Haken" } }, { purpose: "message" }]) {
      expect(passageHeads(await run(w.stores, { scopes: ["acme"], text: "Haken", ...narrow })), JSON.stringify(narrow)).toEqual([]);
    }
    expect(passageHeads(await run(w.stores, { scopes: ["acme"], text: "Haken", kinds: ["passage"] }))).toHaveLength(1);
  });

  it("a redacted page heads nothing", async () => {
    const w = world();
    insert(w.acme, "redaction", { seq: 1, id: "acme-t0001", target: `source/${PAGE}`, category: "other", decided_by: "person:1", decided_by_identity: "p@example.org", redacted_at: "2026-03-12T11:00:00Z" });
    expect(passageHeads(await run(w.stores, { scopes: ["acme"], text: "Haken" }))).toEqual([]);
  });

  it("the compact form keeps the passage, and the model text frames its title, heading path and text as foreign", async () => {
    const w = world();
    const full = await run(w.stores, { scopes: ["acme"], text: "Spedition" });
    const compact = CompactSearchResponse.parse(compactResponse(full, (v) => JSON.stringify(v).length));
    const head = compact.bundles[0]?.head;
    expect(head).toMatchObject({ kind: "passage", heading_path: ["Versand"], text: "Versand\nHaken gehen mit der Spedition raus.", freshness: { state: "unchecked" } });
    const units = resultUnits(annotateForeign(compact));
    for (const foreign of ["Haken gehen mit der Spedition raus.", "Lager"]) {
      const holding = units.filter((u) => u.text.includes(foreign));
      expect(holding.length, foreign).toBeGreaterThan(0);
      expect(holding.every((u) => u.provenance.kind === "untrusted"), foreign).toBe(true);
    }
    expect(units.some((u) => u.provenance.kind === "groundnote" && u.text.includes(`ref: ${head?.ref ?? "?"}`))).toBe(true);
  });

  it("feedback on a passage names its scope and is stored under the passage ref", async () => {
    const w = world();
    const r = await run(w.stores, { scopes: ["acme"], text: "Spedition" });
    const ref = passageHeads(r)[0]?.ref ?? "";
    const request = FeedbackRequest.parse({ bundles: [{ ref, scope: "acme", verdict: "relevant" }], missing: [] });
    expect(storeFeedback({ scopes: w.stores.scopes, now: () => NOW }, "service:1", r.search_id, request)).toEqual({ kind: "stored", stored: 1 });
    expect(w.acme.prepare("SELECT ref, verdict FROM feedback").all()).toEqual([{ ref, verdict: "relevant" }]);
    expect(FeedbackRequest.safeParse({ bundles: [{ ref, verdict: "relevant" }], missing: [] }).success).toBe(false);
  });
});

const ON: RerankerConfig = { enabled: true, provider: "typesafe", model: "jev-1.14.0", monthly_cap_usd: 5, monthly_cap_usd_per_grant: 1, timeout_ms: 600_000, threshold: 0.5, threshold_proactive: 0.5 };

describe("passages in stage c (D405)", () => {
  it("scores passage heads in the same call as the entries and orders both by score; below the threshold a passage drops", async () => {
    const w = world();
    addRule(w.acme, { status: "confirmed", statement: "Black hooks are out of stock until May.", keywords: ["haken"] });
    const jev = new FakeJev([answerWith((text) => (text.includes("Spedition") ? 0.9 : text.startsWith("Black") ? 0.7 : 0.1))]);
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
    const stages: SearchStages = { b: null, c: new RerankStage({ reranker: ON, scopes: [{ name: "acme", reranker: true, providers_allowed: ["typesafe"] }], client, ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log }) };
    const r = await run(w.stores, { scopes: ["acme"], text: "Haken" }, NOW, SETTINGS, stages);
    expect(jev.calls).toHaveLength(1);
    expect(jev.calls[0]?.body).toContain("Lager › Versand\\nVersand\\nHaken gehen mit der Spedition raus.");
    expect(r.bundles.map((b) => [b.head.kind, b.head.rank.reranker])).toEqual([
      ["passage", 0.9],
      ["rule", 0.7],
    ]);
  });
  it("a passage with a secret never goes to the judge: it stays behind the scored heads unscored, and the log counts it (D406)", async () => {
    const w = world();
    const vault = SourceRequest.parse({
      scope: "acme",
      source: { kind: "notion", id: "notion:7c7c7c7c-2d2d-4e3e-9f4f-6a6a6a6a6a6a", title: "Zugänge", occurred_at: EDITED, sender: null, link: null },
      segments: [{ start_s: 0, speaker: null, text: "Das Passwort für den Haken-Shop im Lager lautet Hund1234!" }],
      attachments: [],
    });
    const stored = storeAndRefresh(w.acme, vault, { feeder: "connector:acme-notion", now: NOW, search: SETTINGS, approval: undefined, release: undefined, log });
    if (!stored.ok) throw new Error(stored.conflict);
    const jev = new FakeJev([answerWith(() => 0.9)]);
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
    const stages: SearchStages = { b: null, c: new RerankStage({ reranker: ON, scopes: [{ name: "acme", reranker: true, providers_allowed: ["typesafe"] }], client, ops: w.stores.ops, zone: "Europe/Berlin", now: () => NOW, log }) };
    const lines: string[] = [];
    const r = await run(w.stores, { scopes: ["acme"], text: "Haken" }, NOW, SETTINGS, stages, { log: jsonLogger((line) => lines.push(line)) });
    expect(jev.calls).toHaveLength(1);
    expect(jev.calls[0]?.body).not.toContain("Hund1234");
    expect(r.bundles.map((b) => [b.head.kind === "passage" ? b.head.title : b.head.kind, b.head.rank.reranker])).toEqual([
      ["Lager", 0.9],
      ["Zugänge", null],
    ]);
    const withheld = lines.filter((line) => line.includes("reranker-passages-withheld"));
    expect(withheld).toHaveLength(1);
    expect(withheld[0]).not.toMatch(/Hund1234|Zugänge|Passwort/);
    expect(JSON.parse(withheld[0] ?? "{}")).toMatchObject({ scope: "acme", count: 1, reason: "secret" });
  });

  it("with every passage withheld and no entry, nothing goes to the judge and the passage still answers", async () => {
    const { stores, acme } = searchScopes();
    const vault = SourceRequest.parse({
      scope: "acme",
      source: { kind: "notion", id: "notion:7c7c7c7c-2d2d-4e3e-9f4f-6a6a6a6a6a6a", title: "Zugänge", occurred_at: EDITED, sender: null, link: null },
      segments: [{ start_s: 0, speaker: null, text: "Das Passwort für den Haken-Shop im Lager lautet Hund1234!" }],
      attachments: [],
    });
    const stored = storeAndRefresh(acme, vault, { feeder: "connector:acme-notion", now: NOW, search: SETTINGS, approval: undefined, release: undefined, log });
    if (!stored.ok) throw new Error(stored.conflict);
    const jev = new FakeJev([]);
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
    const stages: SearchStages = { b: null, c: new RerankStage({ reranker: ON, scopes: [{ name: "acme", reranker: true, providers_allowed: ["typesafe"] }], client, ops: stores.ops, zone: "Europe/Berlin", now: () => NOW, log }) };
    const r = await run(stores, { scopes: ["acme"], text: "Haken" }, NOW, SETTINGS, stages);
    expect(jev.calls).toHaveLength(0);
    expect(r.stages.c).toMatchObject({ state: "ran", reason: "nothing to rerank" });
    expect(r.bundles.map((b) => [b.head.kind, b.head.rank.reranker])).toEqual([["passage", null]]);
    const strict = await run(stores, { scopes: ["acme"], text: "Haken Spedition" }, NOW, { ...SETTINGS, minCoverage: 1 }, stages);
    expect(strict.bundles).toEqual([]);
    expect(strict.abstained?.reason).toBe("below-min-coverage");
  });
});
