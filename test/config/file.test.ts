import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { StartupError } from "../../src/config/errors.js";
import { isIanaZone, loadConfigFile, modelDirOf, parseConfig, rerankerScopes } from "../../src/config/file.js";
import { validConfig } from "../support/config.js";

function refusalOf(json: unknown): StartupError {
  try {
    parseConfig(json);
  } catch (error) {
    if (error instanceof StartupError) return error;
    throw error;
  }
  throw new Error("expected parseConfig to refuse");
}

describe("parseConfig", () => {
  it("accepts a valid config and fills the defaults", () => {
    const config = parseConfig(validConfig());
    expect(config.recheck_after_days).toBe(180);
    expect(config.search.synonyms).toEqual([]);
    expect(config.search.languages).toEqual(["de", "en"]);
  });

  it("needs backup.retention_days: a guessed default would state a false erasure deadline", () => {
    const withoutRetention = { ...(validConfig().backup as Record<string, unknown>) };
    delete withoutRetention.retention_days;
    expect(() => parseConfig({ ...validConfig(), backup: withoutRetention })).toThrow(/retention_days/);
    expect(() => parseConfig({ ...validConfig(), backup: { ...(validConfig().backup as object), retention_days: 0 } })).toThrow(/retention_days/);
  });

  it("bounds a file by backup.max_plain_bytes, 1 GiB unless set", () => {
    const rest = { ...(validConfig().backup as Record<string, unknown>) };
    delete rest.max_plain_bytes;
    expect(parseConfig({ ...validConfig(), backup: rest }).backup.max_plain_bytes).toBe(1024 ** 3);
    expect(parseConfig({ ...validConfig(), backup: { ...rest, max_plain_bytes: 5 } }).backup.max_plain_bytes).toBe(5);
  });

  it("accepts both backup kinds", () => {
    const copy = {
      ...validConfig(),
      backup: { kind: "copy", directory: "/backup", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30 },
    };
    expect(parseConfig(copy).backup.kind).toBe("copy");
    expect(parseConfig(validConfig()).backup.kind).toBe("litestream");
  });

  it("rejects an unknown key at the top level and nested", () => {
    expect(refusalOf({ ...validConfig(), no_such_key: [] }).message).toContain("no_such_key");
    const nested = validConfig();
    nested.search = { semantic: { enabled: false }, reranker: { enabled: false }, model: "x" };
    expect(refusalOf(nested).reason).toBe("config-invalid");
  });

  it("defaults semantic and reranker to off and every scope's reranker to false", () => {
    const config = validConfig();
    config.search = {};
    const parsed = parseConfig(config);
    expect(parsed.search.semantic).toEqual({ enabled: false });
    expect(parsed.search.reranker).toEqual({ enabled: false });
    expect(parsed.search.passage_check).toEqual({ heads: 3, timeout_ms: 1000 });
    expect(parsed.scopes.map((s) => s.reranker)).toEqual([false, false]);
  });

  it("defaults accept_mcp_sources to false, refuses a non-boolean and takes the scopes example of docs/configuration.md", () => {
    expect(parseConfig(validConfig()).scopes.map((s) => s.accept_mcp_sources)).toEqual([false, false]);
    expect(refusalOf({ ...validConfig(), scopes: [{ name: "acme", providers_allowed: [], accept_mcp_sources: "yes" }] }).message).toContain("accept_mcp_sources");
    const doc = readFileSync(join(import.meta.dirname, "../../docs/configuration.md"), "utf8");
    const block = /```json\n("scopes": \[[^`]*?accept_mcp_sources[^`]*?\])\n```/.exec(doc)?.[1];
    expect(block).toBeDefined();
    const example = JSON.parse(`{${block ?? ""}}`) as Record<string, unknown>;
    expect(parseConfig({ ...validConfig(), ...example }).scopes.map((s) => [s.name, s.accept_mcp_sources])).toEqual([["sales", true], ["board", false]]);
  });

  it("fills the defaults of an enabled semantic stage and reranker", () => {
    const config = { ...validConfig(), search: { semantic: { enabled: true }, reranker: { enabled: true } } };
    const parsed = parseConfig(config);
    expect(parsed.search.semantic).toEqual({ enabled: true, model: "granite-embedding-311m-multilingual-r2" });
    expect(parsed.search.reranker).toEqual({
      enabled: true,
      provider: "typesafe",
      model: "jev-1.14.0",
      monthly_cap_usd: 5,
      monthly_cap_usd_per_grant: 1,
      monthly_cap_usd_agents: 1,
      timeout_ms: 1000,
      threshold: 0.3,
      threshold_proactive: 0.5,
    });
  });

  it("accepts every key of the semantic stage and reranker and the scope switch", () => {
    const config = {
      ...validConfig(),
      scopes: [{ name: "acme", providers_allowed: ["local", "typesafe"], reranker: true }],
      search: {
        semantic: { enabled: true, model: "granite-embedding-97m-multilingual-r2", model_dir: "/srv/models" },
        reranker: { enabled: true, provider: "typesafe", model: "jev-1.14.0", monthly_cap_usd: 0, monthly_cap_usd_per_grant: 0, monthly_cap_usd_agents: 1000, timeout_ms: 100, threshold: 1 },
      },
    };
    const parsed = parseConfig(config);
    expect(parsed.search.semantic).toEqual({ enabled: true, model: "granite-embedding-97m-multilingual-r2", model_dir: "/srv/models" });
    expect(parsed.scopes[0]?.reranker).toBe(true);
  });

  it("loads search_order, default reranker, next to quote support; refuses another value and rerank_search (stages-b-c.md §17.5)", () => {
    const config = {
      ...validConfig(),
      scopes: [
        { name: "privat", providers_allowed: ["typesafe"], reranker: true, search_order: "pool" },
        { name: "acme", providers_allowed: ["typesafe"], reranker: true },
        { name: "beta", providers_allowed: [], search_order: "pool" },
      ],
      search: { semantic: { enabled: false }, reranker: { enabled: true } },
      memory: { scopes: { privat: { jev_uses: ["support"] } } },
    };
    const parsed = parseConfig(config);
    expect(parsed.scopes.map((s) => [s.name, s.search_order])).toEqual([
      ["privat", "pool"],
      ["acme", "reranker"],
      ["beta", "pool"],
    ]);
    expect(parsed.memory.scopes.privat?.jev_uses).toEqual(["support"]);
    expect(rerankerScopes(parsed)).toEqual(["privat", "acme"]);
    expect(refusalOf({ ...config, scopes: [{ name: "privat", providers_allowed: ["typesafe"], reranker: true, search_order: "score" }] }).message).toContain("scopes.0.search_order");
    // never released: a configuration written for #592 refuses to start instead of losing its meaning silently
    expect(refusalOf({ ...config, scopes: [{ name: "privat", providers_allowed: ["typesafe"], reranker: true, rerank_search: false }] }).message).toContain("rerank_search");
  });

  it("refuses the stage c probe's fields on a scope: only the measurement runner sets them (stages-b-c.md §18, F1)", () => {
    const scope = { name: "privat", providers_allowed: ["typesafe"], reranker: true };
    const config = { ...validConfig(), scopes: [scope], search: { semantic: { enabled: false }, reranker: { enabled: true } } };
    expect(parseConfig(config).scopes).toHaveLength(1);
    for (const [key, value] of [["probe", { admit: "visible", features: ["statement"] }], ["admit", "visible"], ["features", ["statement"]]] as const) {
      expect(refusalOf({ ...config, scopes: [{ ...scope, [key]: value }] }).message).toContain(key);
    }
  });

  it.each([
    ["unknown semantic model", { semantic: { enabled: true, model: "e5" } }, "search.semantic.model"],
    ["empty model_dir", { semantic: { enabled: true, model_dir: "" } }, "search.semantic.model_dir"],
    ["unknown semantic key", { semantic: { enabled: true, device: "gpu" } }, "device"],
    ["key on a disabled stage", { semantic: { enabled: false, model: "granite-embedding-97m-multilingual-r2" } }, "model"],
    ["other reranker provider", { reranker: { enabled: true, provider: "jina" } }, "search.reranker.provider"],
    ["other reranker model", { reranker: { enabled: true, model: "jev-2" } }, "search.reranker.model"],
    ["the JEV model only the measurements may ask", { reranker: { enabled: true, model: "jev-1.16.0" } }, "search.reranker.model"],
    ["cap above 1000", { reranker: { enabled: true, monthly_cap_usd: 1001 } }, "monthly_cap_usd"],
    ["negative cap", { reranker: { enabled: true, monthly_cap_usd: -1 } }, "monthly_cap_usd"],
    ["grant cap above 1000", { reranker: { enabled: true, monthly_cap_usd_per_grant: 1001 } }, "monthly_cap_usd_per_grant"],
    ["negative grant cap", { reranker: { enabled: true, monthly_cap_usd_per_grant: -1 } }, "monthly_cap_usd_per_grant"],
    ["agent cap above 1000", { reranker: { enabled: true, monthly_cap_usd_agents: 1001 } }, "monthly_cap_usd_agents"],
    ["negative agent cap", { reranker: { enabled: true, monthly_cap_usd_agents: -1 } }, "monthly_cap_usd_agents"],
    ["timeout below 100", { reranker: { enabled: true, timeout_ms: 99 } }, "timeout_ms"],
    ["timeout above 5000", { reranker: { enabled: true, timeout_ms: 5001 } }, "timeout_ms"],
    ["fractional timeout", { reranker: { enabled: true, timeout_ms: 150.5 } }, "timeout_ms"],
    ["threshold above 1", { reranker: { enabled: true, threshold: 1.1 } }, "threshold"],
    ["threshold_proactive above 1", { reranker: { enabled: true, threshold_proactive: 1.1 } }, "threshold_proactive"],
    ["unknown reranker key", { reranker: { enabled: true, candidates: 50 } }, "candidates"],
  ])("rejects %s", (_name, search, path) => {
    expect(refusalOf({ ...validConfig(), search }).message).toContain(path);
  });

  it.each(["bge-m3", "qwen3-embedding-0.6b"])("refuses the removed model %s and names the replacement", (model) => {
    expect(refusalOf({ ...validConfig(), search: { semantic: { enabled: true, model } } }).message).toBe(
      `config-invalid: search.semantic.model: "${model}" is no longer supported (model of Chinese origin); use "granite-embedding-311m-multilingual-r2"`,
    );
  });

  it("rejects a non-boolean scope reranker", () => {
    const config = { ...validConfig(), scopes: [{ name: "acme", providers_allowed: [], reranker: "yes" }] };
    expect(refusalOf(config).message).toContain("scopes.0.reranker");
  });

  it("defaults connected_externally to none, takes the channels of not_connected and refuses any other", () => {
    expect(parseConfig(validConfig()).scopes.map((s) => s.connected_externally)).toEqual([[], []]);
    const declared = { ...validConfig(), scopes: [{ name: "acme", providers_allowed: [], connected_externally: ["outlook", "teams"] }] };
    expect(parseConfig(declared).scopes[0]?.connected_externally).toEqual(["outlook", "teams"]);
    for (const value of [["hubspot"], ["slack"], "outlook", [""]]) {
      const config = { ...validConfig(), scopes: [{ name: "acme", providers_allowed: [], connected_externally: value }] };
      expect(refusalOf(config).message, JSON.stringify(value)).toContain("scopes.0.connected_externally");
    }
  });

  it("names the scopes where stage c can run and resolves the model directory", () => {
    const parsed = parseConfig({
      ...validConfig(),
      scopes: [
        { name: "acme", providers_allowed: ["typesafe"], reranker: true },
        { name: "beta", providers_allowed: [], reranker: true },
        { name: "gamma", providers_allowed: ["typesafe"] },
      ],
      search: { reranker: { enabled: true }, semantic: { enabled: true, model_dir: "m" } },
    });
    expect(rerankerScopes(parsed)).toEqual(["acme"]);
    expect(rerankerScopes({ ...parsed, search: { ...parsed.search, reranker: { enabled: false } } })).toEqual([]);
    expect(modelDirOf(parsed, "/data")).toBe("/data/m");
    expect(modelDirOf(parseConfig(validConfig()), "/data")).toBe("/data/models");
  });

  it.each([
    ["instance", { instance: "Example" }],
    ["zone offset", { zone: "+02:00" }],
    ["zone unknown", { zone: "Mars/Olympus" }],
    ["public_url trailing slash", { public_url: "https://groundnote.example.org/" }],
    ["public_url not http", { public_url: "ftp://groundnote.example.org" }],
    ["no scopes", { scopes: [] }],
    ["duplicate scopes", { scopes: [{ name: "acme", providers_allowed: [] }, { name: "acme", providers_allowed: [] }] }],
    ["unknown provider", { scopes: [{ name: "acme", providers_allowed: ["other"] }] }],
    ["recheck too small", { recheck_after_days: 29 }],
    ["recheck too large", { recheck_after_days: 731 }],
    ["backup unknown kind", { backup: { kind: "tape" } }],
    ["backup extra key", { backup: { kind: "copy", directory: "/b", deadman_url: "https://h.example.org", retention_days: 30, max_plain_bytes: 2 ** 30, password: "x" } }],
    [
      "auds equal",
      { access: { team_domain: "https://t.cloudflareaccess.com", aud_mcp: "a", aud_approval: "a", aud_api: "b" } },
    ],
    ["synonym group of one", { search: { synonyms: [["haken"]], semantic: { enabled: false }, reranker: { enabled: false } } }],
    ["passage check over ten heads", { search: { passage_check: { heads: 11 } } }],
    ["passage check under 200 ms", { search: { passage_check: { timeout_ms: 199 } } }],
    ["passage check over 5 s", { search: { passage_check: { timeout_ms: 5001 } } }],
    ["passage check extra key", { search: { passage_check: { heads: 3, cap: 60 } } }],
  ])("rejects %s", (_name, patch) => {
    expect(refusalOf({ ...validConfig(), ...patch }).reason).toBe("config-invalid");
  });

  it("accepts a config without access (dev-token mode)", () => {
    const config = validConfig();
    delete config.access;
    expect(parseConfig(config).access).toBeUndefined();
  });
});

describe("isIanaZone", () => {
  it("accepts IANA names and rejects offsets", () => {
    expect(isIanaZone("Europe/Berlin")).toBe(true);
    expect(isIanaZone("UTC")).toBe(true);
    expect(isIanaZone("-01:00")).toBe(false);
    expect(isIanaZone("Nowhere/Town")).toBe(false);
  });
});

describe("loadConfigFile", () => {
  const dir = mkdtempSync(join(tmpdir(), "groundnote-config-"));

  it("names a missing file", () => {
    expect(() => loadConfigFile(join(dir, "missing.json"))).toThrow(/^config-unreadable/);
  });

  it("names invalid JSON", () => {
    const path = join(dir, "broken.json");
    writeFileSync(path, "{");
    expect(() => loadConfigFile(path)).toThrow(/^config-invalid/);
  });

  it("loads a valid file", () => {
    const path = join(dir, "groundnote.json");
    writeFileSync(path, JSON.stringify(validConfig()));
    expect(loadConfigFile(path).instance).toBe("example");
  });
});

describe("parseConfig: at_rest, export_directory, doctor", () => {
  it("fills the doctor defaults and leaves export_directory unset", () => {
    const config = parseConfig(validConfig());
    expect(config.doctor).toEqual({ max_backup_age_hours: 26, max_probe_age_hours: 26 });
    expect(config.at_rest).toEqual({ kind: "volume" });
    expect(config.backup.export_directory).toBeUndefined();
  });

  it("accepts an attested volume, an absolute export directory for both kinds and own age limits", () => {
    const litestream = { ...(validConfig().backup as object), export_directory: "/srv/exports" };
    const config = parseConfig({
      ...validConfig(),
      backup: litestream,
      at_rest: { kind: "volume", attested_at: "2026-02-28" },
      doctor: { max_probe_age_hours: 48 },
    });
    expect(config.at_rest).toEqual({ kind: "volume", attested_at: "2026-02-28" });
    expect(config.backup.export_directory).toBe("/srv/exports");
    expect(config.doctor).toEqual({ max_backup_age_hours: 26, max_probe_age_hours: 48 });
    const copy = { kind: "copy", directory: "/backup", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 2 ** 30, export_directory: "/srv/e" };
    expect(parseConfig({ ...validConfig(), backup: copy }).backup.export_directory).toBe("/srv/e");
    expect(parseConfig({ ...validConfig(), at_rest: { kind: "volume" } }).at_rest).toEqual({ kind: "volume" });
  });

  it.each([
    ["relative export directory", { backup: { kind: "copy", directory: "/b", deadman_url: "https://h.example.org", retention_days: 30, max_plain_bytes: 2 ** 30, export_directory: "exports" } }],
    ["at_rest unknown kind", { at_rest: { kind: "disk" } }],
    ["at_rest sqlcipher", { at_rest: { kind: "sqlcipher" } }],
    ["at_rest null", { at_rest: null }],
    ["at_rest extra key", { at_rest: { kind: "volume", cipher: "aes" } }],
    ["attested_at not a day", { at_rest: { kind: "volume", attested_at: "2026-02-30" } }],
    ["attested_at an instant", { at_rest: { kind: "volume", attested_at: "2026-02-03T00:00:00Z" } }],
    ["doctor unknown key", { doctor: { max_age: 3 } }],
    ["doctor limit zero", { doctor: { max_backup_age_hours: 0 } }],
    ["doctor limit over two weeks", { doctor: { max_probe_age_hours: 337 } }],
    ["doctor limit fractional", { doctor: { max_probe_age_hours: 1.5 } }],
  ])("rejects %s", (_name, patch) => {
    expect(refusalOf({ ...validConfig(), ...patch }).reason).toBe("config-invalid");
  });

  it("rejects a file without at_rest and names the operating step", () => {
    const without = { ...validConfig() };
    delete without.at_rest;
    const refusal = refusalOf(without);
    expect(refusal.reason).toBe("config-invalid");
    expect(refusal.message).toMatch(/at_rest.*encrypted volume/);
  });
});
