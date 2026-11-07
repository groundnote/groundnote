import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { closure, importGraph, ROOT, sourceFiles } from "../../arch/graph.js";

const MEMORY_CONFIG = "src/config/memory/";
const FAKES = "src/contracts/fakes/";
const FORBIDDEN = ["src/db/", "src/decision/", "src/http/", "src/mcp/", "src/structure/"];
/** The one leaf of `src/db` a contract may name, for a type: it imports nothing itself. */
const TYPE_LEAF = "src/db/redaction-columns.ts";

function contractRoots(): string[] {
  return sourceFiles().filter((file) => /^src\/contracts\/[^/]+\.ts$/.test(file));
}

describe("the import graph of the contracts", () => {
  const graph = importGraph();

  it("the config stays in its folder", () => {
    const roots = sourceFiles().filter((file) => file.startsWith(MEMORY_CONFIG));
    expect(roots).toEqual(expect.arrayContaining([`${MEMORY_CONFIG}index.ts`, `${MEMORY_CONFIG}kinds.ts`]));
    expect([...closure(graph, roots)].filter((file) => !file.startsWith(MEMORY_CONFIG))).toEqual([]);
  });

  it("the contracts reach neither storage nor a surface", () => {
    const roots = contractRoots();
    expect(roots).toEqual(expect.arrayContaining(["src/contracts/kinds.ts", "src/contracts/ports.ts"]));
    const reached = closure(graph, roots);
    expect(reached.has("src/domain/schemas.ts")).toBe(true);
    expect([...reached].filter((file) => file !== TYPE_LEAF && FORBIDDEN.some((dir) => file.startsWith(dir)))).toEqual([]);
  });

  it("the one exception is a leaf, and nothing else of src/db comes with it", () => {
    expect(graph.get(TYPE_LEAF)).toEqual([]);
    expect(closure(graph, [TYPE_LEAF])).toEqual(new Set([TYPE_LEAF]));
  });

  it("the one exception is imported for its type only", () => {
    const naming = sourceFiles().filter((file) => file.startsWith("src/contracts/") && graph.get(file)?.includes(TYPE_LEAF));
    expect(naming.sort()).toEqual(["src/contracts/fakes/redaction.ts", "src/contracts/ports.ts"]);
    for (const file of naming) {
      const lines = readFileSync(join(ROOT, file), "utf8").split("\n").filter((line) => line.includes("db/redaction-columns.js"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^import type \{/);
    }
  });

  it("the contracts themselves do not reach the fakes", () => {
    expect([...closure(graph, contractRoots())].filter((file) => file.startsWith(FAKES))).toEqual([]);
  });

  it("nothing in src imports a fake from outside the fakes", () => {
    const importers = [...graph]
      .filter(([file]) => !file.startsWith(FAKES))
      .flatMap(([file, imports]) => imports.filter((target) => target.startsWith(FAKES)).map((target) => `${file} -> ${target}`));
    expect(importers).toEqual([]);
    expect(sourceFiles().some((file) => file.startsWith(FAKES))).toBe(true);
  });
});

describe("the import order of config and schemas", () => {
  const CONFIG = "../../../src/config/memory/index.js";
  const SCHEMAS = "../../../src/domain/schemas.js";

  it("config before schemas does not throw", async () => {
    vi.resetModules();
    const config = await import(CONFIG) as { ENTRY_KINDS: readonly string[] };
    const schemas = await import(SCHEMAS) as { Day: unknown };
    expect(config.ENTRY_KINDS).toHaveLength(8);
    expect(schemas.Day).toBeDefined();
  });

  it("schemas before config does not throw", async () => {
    vi.resetModules();
    const schemas = await import(SCHEMAS) as { Day: unknown };
    const config = await import(CONFIG) as { ENTRY_KINDS: readonly string[] };
    expect(config.ENTRY_KINDS).toHaveLength(8);
    expect(schemas.Day).toBeDefined();
  });

  it.each([
    ["config first", ["./src/config/memory/index.ts", "./src/domain/schemas.ts"]],
    ["schemas first", ["./src/domain/schemas.ts", "./src/config/memory/index.ts"]],
    ["contracts first", ["./src/contracts/kinds.ts", "./src/config/memory/index.ts"]],
  ])("holds in a fresh process, %s", (_order, [first, second]) => {
    const script = `await import(${JSON.stringify(first)}); await import(${JSON.stringify(second)}); console.log("loaded");`;
    const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: ROOT, encoding: "utf8" });
    expect(output.trim()).toBe("loaded");
  });
});
