import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { SearchRequest, SearchToolRequest } from "../../../src/search/schemas.js";

/**
 * F1 (eval/nutzen/SCHNITT.md §7.12, stages-b-c.md §18): the stage c probe is set by the measurement runner alone.
 * No configuration key, no request field, no tool argument and not `src/main.ts` reach it.
 */

const ROOT = join(import.meta.dirname, "../../..");
const SRC = join(ROOT, "src");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

/** The only files of `src/` that may name the probe: its type, the candidate text, stage c and the search. */
const ALLOWED = ["src/search/rerank/probe.ts", "src/search/rerank/candidate-text.ts", "src/search/rerank/stage-c.ts", "src/search/search.ts"];

const PROBE_FIELDS = { probe: { admit: "visible", features: ["statement"] }, admit: "visible", features: ["statement"] };

describe("the stage c probe stays out of every runtime entry (F1)", () => {
  it("exists, and only the probe, the candidate text, stage c and the search name it in src/", () => {
    const naming = sources(SRC)
      .filter((path) => {
        const text = readFileSync(path, "utf8");
        // `./probe.js` only counts beside stage c: src/quality/nutzen/probe.ts is the use measurement's own port
        return /StageCProbe|StageCAdmission|rerank\/probe\.js/.test(text) || (path.includes("/search/rerank/") && /["']\.\/probe\.js["']/.test(text));
      })
      .map((path) => relative(ROOT, path))
      .sort();
    expect(naming).toContain("src/search/rerank/stage-c.ts");
    expect(naming.filter((path) => !ALLOWED.includes(path))).toEqual([]);
  });

  it("src/main.ts builds stage c without a probe", () => {
    const main = readFileSync(join(SRC, "main.ts"), "utf8");
    const built = main.match(/new RerankStage\(\{[^}]*\}\)/g) ?? [];
    expect(built).toHaveLength(1);
    expect(built[0]).not.toMatch(/probe|admit|features/);
  });

  it("the HTTP search request and the MCP search tool refuse probe, admit and features", () => {
    const base = { scopes: ["acme"], text: "hooks" };
    expect(SearchRequest.safeParse(base).success).toBe(true);
    expect(SearchToolRequest.safeParse(base).success).toBe(true);
    for (const [key, value] of Object.entries(PROBE_FIELDS)) {
      expect(SearchRequest.safeParse({ ...base, [key]: value }).success, key).toBe(false);
      expect(SearchToolRequest.safeParse({ ...base, [key]: value }).success, key).toBe(false);
    }
  });
});
