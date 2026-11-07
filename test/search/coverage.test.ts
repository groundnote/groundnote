import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/file.js";
import { searchSettings } from "../../src/domain/rules.js";
import { DEFAULT_FEATURES } from "../../src/search/lexical/options.js";
import { closeStores, NOW, type Stores } from "../support/db.js";
import { validConfig } from "../support/config.js";
import { addRule, run, searchScopes, SETTINGS } from "./support.js";

const HOOKS = "Ask the supplier for the delivery time before ordering black hook rails.";
const INVOICE = "Invoices above 5000 euros need a second signature before payment.";
const KEYS = "Fitters take the van keys from the office before seven in the morning.";

const POSITIVES: [string, Record<string, unknown>, string][] = [
  ["lead example", { text: "Haken in RAL 9005, tiefschwarz" }, "acme-0001"],
  ["question in a mail", { text: "Wie lange ist die Lieferzeit für die schwarzen Haken?" }, "acme-0001"],
  ["synonym only, as a term", { terms: ["tiefschwarz"] }, "acme-0001"],
  ["single keyword", { text: "haken" }, "acme-0001"],
  ["invoice mail", { text: "Rechnung über 7000 Euro, wer muss die Freigabe geben?" }, "acme-0002"],
  ["short question", { text: "Schlüssel für den Transporter" }, "acme-0003"],
];

const WEAK = { text: "Kannst du mir den Schlüssel zum Lager geben? Ich suche noch Kartons für den Umzug." };

describe("coverage and min_coverage (section 7.6a)", () => {
  let stores: Stores;
  beforeAll(() => {
    const ctx = searchScopes();
    stores = ctx.stores;
    addRule(ctx.acme, { status: "confirmed", statement: HOOKS, keywords: ["Haken", "schwarz"] });
    addRule(ctx.acme, { status: "confirmed", statement: INVOICE, keywords: ["Rechnung", "Freigabe"], quote: "ab fünftausend Euro unterschreibt immer noch eine zweite Person" });
    addRule(ctx.acme, { status: "confirmed", statement: KEYS, keywords: ["Transporter", "Schlüssel"], quote: "die Monteure holen die Schlüssel für den Bus morgens ab" });
  });
  afterAll(() => {
    closeStores(stores);
  });

  it.each(POSITIVES)("positive: %s ranks its rule first, with coverage and matched terms", async (_name, body, rule) => {
    const res = await run(stores, { scopes: ["acme"], ...body });
    expect(res.bundles[0]?.head.ref).toBe(`rule/${rule}@2`);
    expect(res.bundles[0]?.head.coverage).toBeGreaterThan(0);
    expect(res.bundles[0]?.head.matched_terms).toBeGreaterThan(0);
    expect(res.abstained).toBeNull();
  });

  it("does not abstain by default: a weak hit comes back with its coverage below 1", async () => {
    const res = await run(stores, { scopes: ["acme"], ...WEAK });
    expect(res.bundles.map((b) => b.head.ref)).toEqual(["rule/acme-0003@2"]);
    expect(res.bundles[0]?.head.coverage).toBeLessThan(1);
    expect(res.abstained).toBeNull();
  });

  it("drops heads below a configured min_coverage and says why, without their content", async () => {
    const weak = await run(stores, { scopes: ["acme"], ...WEAK });
    const coverage = weak.bundles[0]?.head.coverage ?? 0;
    const res = await run(stores, { scopes: ["acme"], ...WEAK }, NOW, { ...SETTINGS, minCoverage: 0.9 });
    expect(res.bundles).toEqual([]);
    expect(res.abstained).toEqual({ reason: "below-min-coverage", best_coverage: coverage, min_coverage: 0.9 });
    expect(res.stages.a).toMatchObject({ state: "ran", reason: null });
    expect(JSON.stringify(res)).not.toContain(KEYS);
    const db = stores.scopes.open("acme");
    expect(db.prepare("SELECT refs, outcome FROM search_log WHERE id = ?").get(res.search_id)).toEqual({ refs: "[]", outcome: 200 });
  });

  it("keeps the heads at or above min_coverage", async () => {
    const open = await run(stores, { scopes: ["acme"], text: "haken" });
    const coverage = open.bundles[0]?.head.coverage ?? 0;
    const res = await run(stores, { scopes: ["acme"], text: "haken" }, NOW, { ...SETTINGS, minCoverage: coverage });
    expect(res.bundles.map((b) => b.head.ref)).toEqual(["rule/acme-0001@2"]);
  });

  it("reports no-candidate when nothing matched at all", async () => {
    const res = await run(stores, { scopes: ["acme"], terms: ["kaffeemaschine"] });
    expect(res.bundles).toEqual([]);
    expect(res.abstained).toEqual({ reason: "no-candidate", best_coverage: null, min_coverage: 0 });
  });
});

describe("search.lexical and search.min_coverage in groundnote.json", () => {
  const withSearch = (search: Record<string, unknown>): Record<string, unknown> => ({
    ...validConfig(),
    search: { semantic: { enabled: false }, reranker: { enabled: false }, ...search },
  });

  it("defaults to the module defaults and no minimum coverage", () => {
    const settings = searchSettings(parseConfig(validConfig()));
    expect(settings.minCoverage).toBe(0);
    expect(settings.lexical.features).toEqual(DEFAULT_FEATURES);
    expect(settings.lexical.fusion).toBe("score");
    expect(searchSettings(parseConfig(withSearch({ min_coverage: 0.25 }))).minCoverage).toBe(0.25);
  });

  it("passes switches, weights and the scope's synonyms and languages to the lexical stage", () => {
    const settings = searchSettings(
      parseConfig(
        withSearch({
          synonyms: [["Haken", "Hook"]],
          languages: ["de"],
          lexical: { features: { trigram: true, fuzzy: false }, fusion: "rrf", sub_weights: { syn: 0.4 } },
        }),
      ),
    );
    expect(settings.lexical.features).toEqual({ ...DEFAULT_FEATURES, trigram: true, fuzzy: false });
    expect(settings.lexical.fusion).toBe("rrf");
    expect(settings.lexical.subWeights.syn).toBe(0.4);
    expect(settings.lexical.subWeights.word).toBe(1);
    expect(settings.lexical.synonyms).toEqual([["Haken", "Hook"]]);
    expect(settings.lexical.languages).toEqual(["de"]);
  });

  it.each([-0.1, 1.5, "0.5"])("rejects min_coverage %s", (value) => {
    expect(() => parseConfig(withSearch({ min_coverage: value }))).toThrow(/search\.min_coverage/);
  });

  it("rejects the removed min_relevance and unknown lexical keys", () => {
    expect(() => parseConfig(withSearch({ min_relevance: 0.5 }))).toThrow(/search/);
    expect(() => parseConfig(withSearch({ lexical: { features: { bm42: true } } }))).toThrow(/search\.lexical\.features/);
    expect(() => parseConfig(withSearch({ lexical: { pool_size: 50 } }))).toThrow(/search\.lexical/);
  });
});
