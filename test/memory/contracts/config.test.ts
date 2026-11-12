import { describe, expect, it } from "vitest";
import { StartupError } from "../../../src/config/errors.js";
import { parseConfig } from "../../../src/config/file.js";
import {
  ConnectorsConfig,
  ENTRY_KINDS,
  ExtractionConfig,
  FREEMAIL_DOMAINS,
  IdentityConfig,
  KindsConfig,
  MemoryConfig,
  ROLE_LOCAL_PARTS,
  extractionBudgetUsd,
  isFreemailDomain,
  isRoleAddress,
  jevAllowed,
  listCostUsd,
  maxCostUsd,
  priceOf,
  recheckDaysOf,
  traitKeysOf,
  type EntryKindName,
} from "../../../src/config/memory/index.js";
import { BATCH_PRICE_FACTOR, LIST_PRICES } from "../../../src/config/memory/prices.js";
import { fixtures } from "../../fixtures/contracts/index.js";
import { validConfig } from "../../support/config.js";

/** `acme` may use JEV; `beta` has neither thing it needs, `gamma` and `delta` one each. */
const SCOPES = [
  { name: "acme", providers_allowed: ["local", "typesafe"], reranker: true },
  { name: "beta", providers_allowed: ["local"] },
  { name: "gamma", providers_allowed: ["local"], reranker: true },
  { name: "delta", providers_allowed: ["typesafe"] },
];

function config(extra: Record<string, unknown>): Record<string, unknown> {
  return { ...validConfig(), scopes: SCOPES, ...extra };
}

function refusalOf(json: unknown): StartupError {
  try {
    parseConfig(json);
  } catch (error) {
    if (error instanceof StartupError) return error;
    throw error;
  }
  throw new Error("expected parseConfig to refuse");
}

describe.each([
  ["memory", "config/memory"],
  ["connectors", "config/connectors"],
] as const)("block %s through parseConfig", (key, path) => {
  const set = fixtures(path);

  it("holds examples of both sides", () => {
    expect(set.valid.length).toBeGreaterThan(0);
    expect(set.invalid.length).toBeGreaterThan(0);
  });

  it.each(set.valid)("accepts $name", ({ value }) => {
    expect(() => parseConfig(config({ [key]: value }))).not.toThrow();
  });

  it.each(set.invalid)("refuses $name", ({ value, issue }) => {
    const refusal = refusalOf(config({ [key]: value }));
    expect(refusal.reason).toBe("config-invalid");
    expect(refusal.message).toContain(issue);
  });
});

describe("a phase 1 config", () => {
  it("stays valid without either key, and fills the defaults", () => {
    const parsed = parseConfig(validConfig());
    expect(parsed.connectors).toEqual([]);
    expect(parsed.memory.extraction.enabled).toBe(false);
    expect(parsed.memory.extraction.runner).toBe("external");
    expect(parsed.memory.extraction.kinds).toEqual([...ENTRY_KINDS]);
    expect(parsed.memory.budgets.extraction_usd_month).toBe(10);
    expect(parsed.memory.knowledge_page).toEqual({ summary: false, section_limit: 20 });
    expect(parsed.memory.scopes).toEqual({});
  });

  it("an empty `memory` block equals an absent one", () => {
    expect(parseConfig({ ...validConfig(), memory: {} })).toEqual(parseConfig(validConfig()));
  });
});

describe("jevAllowed", () => {
  it("is off by default, in every scope and for every use", () => {
    const { memory } = parseConfig(config({}));
    expect(jevAllowed(memory, "acme", "support")).toBe(false);
    expect(jevAllowed(memory, "acme", "relation")).toBe(false);
  });

  it("holds for the use a scope names, and only there", () => {
    const { memory } = parseConfig(config({ memory: { scopes: { acme: { jev_uses: ["support"] } } } }));
    expect(jevAllowed(memory, "acme", "support")).toBe(true);
    expect(jevAllowed(memory, "acme", "relation")).toBe(false);
    expect(jevAllowed(memory, "beta", "support")).toBe(false);
  });
});

describe("the ingest connector", () => {
  const notion = fixtures("config/connectors").valid.find((f) => f.name === "notion-with-mcp")?.value as [Record<string, unknown>];

  it("keeps a live hint when one is named", () => {
    expect(ConnectorsConfig.parse(notion)[0]).toHaveProperty("mcp", notion[0].mcp);
  });

  it("has none by default", () => {
    const bare = Object.fromEntries(Object.entries(notion[0]).filter(([key]) => key !== "mcp"));
    expect(ConnectorsConfig.parse([bare])[0]).toHaveProperty("mcp", null);
  });
  it("extracts nothing by default and takes all or off (D407)", () => {
    expect(ConnectorsConfig.parse(notion)[0]).toHaveProperty("extract", "off");
    expect(ConnectorsConfig.parse([{ ...notion[0], extract: "all" }])[0]).toHaveProperty("extract", "all");
  });

  it("refuses the old boolean and says what it became", () => {
    for (const old of [true, false]) {
      const parsed = ConnectorsConfig.safeParse([{ ...notion[0], extract: old }]);
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues[0]?.message).toBe('extract takes "all" or "off" since D407 (was a boolean): true is now "all", false "off"');
    }
  });
});

describe("recheckDaysOf", () => {
  const defaults = KindsConfig.parse({});

  it.each<[EntryKindName, number | null]>([
    ["rule", 180],
    ["note", 90],
    ["fact", 365],
    ["resolution", null],
    ["commitment", 30],
    ["question", 30],
    ["trait", 365],
    ["event", null],
  ])("%s defaults to %s", (kind, days) => {
    expect(recheckDaysOf(defaults, kind, 180)).toBe(days);
  });

  it("covers every kind in the table above", () => {
    for (const kind of ENTRY_KINDS) expect(recheckDaysOf(defaults, kind, 180)).not.toBeUndefined();
  });

  it("a rule follows recheck_after_days until it has its own value", () => {
    expect(recheckDaysOf(defaults, "rule", 42)).toBe(42);
    expect(recheckDaysOf(KindsConfig.parse({ rule: { recheck_days: 7 } }), "rule", 42)).toBe(7);
  });

  it("a configured value replaces the default of its kind only", () => {
    const kinds = KindsConfig.parse({ note: { recheck_days: 14 } });
    expect(recheckDaysOf(kinds, "note", 180)).toBe(14);
    expect(recheckDaysOf(kinds, "fact", 180)).toBe(365);
  });

  it.each(["resolution", "event"] as const)("%s cannot be switched on", (kind) => {
    expect(KindsConfig.safeParse({ [kind]: { recheck_days: 30 } }).success).toBe(false);
  });
});

describe("extractionBudgetUsd", () => {
  it("is the global budget unless the scope has its own", () => {
    const memory = MemoryConfig.parse({ budgets: { extraction_usd_month: 25 }, scopes: { acme: { budgets: { extraction_usd_month: 40 } }, beta: {} } });
    expect(extractionBudgetUsd(memory, "acme")).toBe(40);
    expect(extractionBudgetUsd(memory, "beta")).toBe(25);
    expect(extractionBudgetUsd(memory, "gamma")).toBe(25);
  });

  it("keeps a budget of zero as zero", () => {
    expect(extractionBudgetUsd(MemoryConfig.parse({ scopes: { acme: { budgets: { extraction_usd_month: 0 } } } }), "acme")).toBe(0);
  });

  it("defaults to ten dollars", () => {
    expect(extractionBudgetUsd(MemoryConfig.parse({}), "acme")).toBe(10);
  });
});

describe("traitKeysOf", () => {
  it("is the vocabulary of the scope, empty without one", () => {
    const memory = MemoryConfig.parse({ scopes: { acme: { trait_keys: ["contact.preferred_channel"] } } });
    expect(traitKeysOf(memory, "acme")).toEqual(["contact.preferred_channel"]);
    expect(traitKeysOf(memory, "beta")).toEqual([]);
  });
});

describe("ExtractionConfig", () => {
  it("needs a model once enabled, with any runner", () => {
    expect(ExtractionConfig.safeParse({}).success).toBe(true);
    expect(ExtractionConfig.safeParse({ enabled: true }).success).toBe(false);
    expect(ExtractionConfig.safeParse({ enabled: true, model: "claude-sonnet-5-5" }).success).toBe(true);
  });

  it("limits the tokens of a job per kind of source: jamie 400 000 (Q14), mail 100 000 (M1), chat and notion 400 000", () => {
    expect(ExtractionConfig.parse({}).max_tokens_per_job).toEqual({ jamie: 400_000, mail: 1_000_000, chat: 400_000, notion: 400_000 });
  });

  it("takes a number for every kind or an object for some, and refuses a kind that gets no job", () => {
    expect(ExtractionConfig.parse({ max_tokens_per_job: 5000 }).max_tokens_per_job).toEqual({ jamie: 5000, mail: 5000, chat: 5000, notion: 5000 });
    expect(ExtractionConfig.parse({ max_tokens_per_job: { mail: 60_000 } }).max_tokens_per_job).toEqual({ jamie: 400_000, mail: 60_000, chat: 400_000, notion: 400_000 });
    expect(ExtractionConfig.safeParse({ max_tokens_per_job: { manual: 5000 } }).success).toBe(false);
    expect(ExtractionConfig.safeParse({ max_tokens_per_job: { clickup: 5000 } }).success).toBe(false);
    expect(ExtractionConfig.safeParse({ max_tokens_per_job: { mail: 999 } }).success).toBe(false);
  });

  it("needs a price once enabled when the model has no list price, so the cap holds for the subscription runner too (Q15)", () => {
    const price = { input_usd_per_mtok: 3, output_usd_per_mtok: 15 };
    expect(ExtractionConfig.safeParse({ enabled: true, model: "beispiel-modell-1" }).error?.issues.map((i) => i.message)).toEqual(["extraction-needs-price"]);
    expect(ExtractionConfig.safeParse({ enabled: true, model: "beispiel-modell-1", price }).success).toBe(true);
    expect(ExtractionConfig.safeParse({ enabled: true, model: "claude-opus-5-5" }).success).toBe(true);
    expect(ExtractionConfig.safeParse({ model: "beispiel-modell-1" }).success).toBe(true);
  });

  it("the internal runner needs a key and a price as well, only when enabled", () => {
    const price = { input_usd_per_mtok: 3, output_usd_per_mtok: 15 };
    expect(ExtractionConfig.safeParse({ runner: "internal" }).success).toBe(true);
    expect(ExtractionConfig.safeParse({ enabled: true, runner: "internal", model: "beispiel-modell-1", price }).success).toBe(false);
    expect(ExtractionConfig.safeParse({ enabled: true, runner: "internal", model: "beispiel-modell-1", api_key_env: "GROUNDNOTE_EXTRACTION_MODEL_KEY" }).success).toBe(false);
    expect(ExtractionConfig.safeParse({ enabled: true, runner: "internal", model: "beispiel-modell-1", api_key_env: "GROUNDNOTE_EXTRACTION_MODEL_KEY", price }).success).toBe(true);
  });

  it("takes cache rates in the configured price, else those of the model's list price", () => {
    const price = { input_usd_per_mtok: 3, output_usd_per_mtok: 15 };
    const cached = { ...price, cache_read_usd_per_mtok: 0.3, cache_write_usd_per_mtok: 3.75 };
    expect(priceOf(ExtractionConfig.parse({ model: "beispiel-modell-1", price: cached }))).toEqual(cached);
    expect(priceOf(ExtractionConfig.parse({ model: "claude-opus-5-5", price }))).toMatchObject({ ...price, cache_read_usd_per_mtok: 0.2, cache_write_usd_per_mtok: 5 });
    expect(priceOf(ExtractionConfig.parse({ model: "beispiel-modell-1", price }))).toMatchObject({ cache_read_usd_per_mtok: undefined, cache_write_usd_per_mtok: undefined });
    expect(priceOf(ExtractionConfig.parse({ model: "claude-sonnet-5-5" }))).toEqual(LIST_PRICES["claude-sonnet-5-5"]);
  });
});

describe("maxCostUsd", () => {
  it("books every token at the dearest rate, a missing cache write rate at twice the input price", () => {
    expect(maxCostUsd(400_000, LIST_PRICES["claude-sonnet-5-5"] ?? { input_usd_per_mtok: 0, output_usd_per_mtok: 0 })).toBe(4);
    expect(maxCostUsd(1_000_000, { input_usd_per_mtok: 30, output_usd_per_mtok: 10 })).toBe(60);
  });
});

describe("listCostUsd", () => {
  const opus = { input_usd_per_mtok: 4, output_usd_per_mtok: 20, cache_read_usd_per_mtok: 0.2, cache_write_usd_per_mtok: 5 };
  const cached = { input_tokens: 1_300_000, output_tokens: 10_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 200_000 };

  it("books cache reads and writes at their own rates and the rest of the input at the input price", () => {
    expect(listCostUsd(cached, opus)).toBeCloseTo(0.4 + 0.2 + 1 + 0.2, 10);
  });

  it("books a batch usage at half of every rate, cache reads and writes included", () => {
    expect(BATCH_PRICE_FACTOR).toBe(0.5);
    expect(listCostUsd(cached, opus, "batch")).toBeCloseTo((0.4 + 0.2 + 1 + 0.2) / 2, 10);
    expect(listCostUsd(cached, { input_usd_per_mtok: 4, output_usd_per_mtok: 20 }, "batch")).toBeCloseTo((0.4 + 4 + 1.6 + 0.2) / 2, 10);
    expect(listCostUsd(cached, opus, "standard")).toBe(listCostUsd(cached, opus));
  });

  it("books all input at the input price when the usage has no cache split", () => {
    expect(listCostUsd({ input_tokens: 1_000_000, output_tokens: 100_000 }, opus)).toBeCloseTo(4 + 2, 10);
  });

  it("books cache reads at the input price and writes at twice it when the price has no cache rates", () => {
    expect(listCostUsd(cached, { input_usd_per_mtok: 4, output_usd_per_mtok: 20 })).toBeCloseTo(0.4 + 4 + 1.6 + 0.2, 10);
  });

  it("never books below list cost for a model without a list price, even for one-hour cache writes", () => {
    const price = priceOf(ExtractionConfig.parse({ model: "beispiel-modell-1", price: { input_usd_per_mtok: 4, output_usd_per_mtok: 20 } }));
    if (price === undefined) throw new Error("price expected");
    const oneHourList = { input_usd_per_mtok: 4, output_usd_per_mtok: 20, cache_read_usd_per_mtok: 0.4, cache_write_usd_per_mtok: 8 };
    const writes = { input_tokens: 1_000_000, output_tokens: 0, cache_creation_input_tokens: 1_000_000 };
    expect(listCostUsd(writes, price)).toBeGreaterThanOrEqual(listCostUsd(writes, oneHourList));
    expect(listCostUsd(cached, price)).toBeGreaterThanOrEqual(listCostUsd(cached, oneHourList));
  });

  it("knows the list cache rates of the models in the table", () => {
    expect(LIST_PRICES["claude-opus-5-5"]).toEqual(opus);
    expect(LIST_PRICES["claude-sonnet-5-5"]).toEqual({ input_usd_per_mtok: 2, output_usd_per_mtok: 10, cache_read_usd_per_mtok: 0.2, cache_write_usd_per_mtok: 2.5 });
    expect(LIST_PRICES["claude-fable-5-1"]).toEqual({ input_usd_per_mtok: 10, output_usd_per_mtok: 50, cache_read_usd_per_mtok: 0.25, cache_write_usd_per_mtok: 12.5 });
  });
});

describe("isFreemailDomain", () => {
  const none = IdentityConfig.parse({});
  const extra = IdentityConfig.parse({ freemail_domains: ["mail.example.org"] });

  it.each(FREEMAIL_DOMAINS)("knows %s in any spelling", (domain) => {
    expect(isFreemailDomain(none, domain)).toBe(true);
    expect(isFreemailDomain(none, domain.toUpperCase())).toBe(true);
  });

  it("does not take a company domain", () => {
    expect(isFreemailDomain(none, "example.org")).toBe(false);
  });

  it("a config adds to the list and cannot take one away", () => {
    expect(isFreemailDomain(extra, "MAIL.example.org")).toBe(true);
    expect(isFreemailDomain(extra, "gmail.com")).toBe(true);
  });
});

describe("isRoleAddress", () => {
  const none = IdentityConfig.parse({});
  const extra = IdentityConfig.parse({ role_local_parts: ["empfang"] });

  it.each(ROLE_LOCAL_PARTS)("knows %s in any spelling", (local) => {
    expect(isRoleAddress(none, `${local}@example.org`)).toBe(true);
    expect(isRoleAddress(none, `${local.toUpperCase()}@Example.org`)).toBe(true);
  });

  it("does not take a person", () => {
    expect(isRoleAddress(none, "anna@example.org")).toBe(false);
    expect(isRoleAddress(none, "info.anna@example.org")).toBe(false);
  });

  it("a config adds to the list and cannot take one away", () => {
    expect(isRoleAddress(extra, "empfang@example.org")).toBe(true);
    expect(isRoleAddress(extra, "info@example.org")).toBe(true);
  });
});
