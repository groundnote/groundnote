import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

// The public app and its routes load in any order: no module `src/http/app.ts` loads at run time loads `app.ts` back, so
// a constant a route derives from another module's constant, such as `OPERATIONS_PATH` from `SEALED_PATH`, never reads it
// before it is set.

const ROOT = resolve(import.meta.dirname, "../..");
const APP = resolve(ROOT, "src/http/app.ts");

/** The relative specifiers a module loads at run time: `import type` and `export type` load nothing. */
function runtimeImports(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const specifiers = Array.from(text.matchAll(/^(?:import|export)\s+(?!type\b)(?:[^;"]*?\sfrom\s+)?"(\.{1,2}\/[^"]+)"/gm), (match) => match[1] ?? "");
  return specifiers.map((specifier) => resolve(dirname(file), specifier.replace(/\.js$/, ".ts"))).filter((path) => existsSync(path));
}

/** Every module `from` reaches at run time, `from` itself not included unless a path leads back to it. */
function reached(from: string): Set<string> {
  const seen = new Set<string>();
  const queue = runtimeImports(from);
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (seen.has(next)) continue;
    seen.add(next);
    queue.push(...runtimeImports(next));
  }
  return seen;
}

describe("the import graph of the public app", () => {
  it("has no module that app.ts loads at run time load app.ts back", () => {
    const back = [...reached(APP)].filter((module) => runtimeImports(module).includes(APP)).map((module) => relative(ROOT, module));
    expect(back).toEqual([]);
  });

  it("reads runtime imports, not type imports", () => {
    expect(runtimeImports(resolve(ROOT, "src/http/routes/sealed-operations.ts")).map((module) => relative(ROOT, module))).toContain("src/http/routes/sealed.ts");
    expect(reached(APP).has(resolve(ROOT, "src/http/routes/sealed-operations.ts"))).toBe(true);
  });

  it("derives the sealed paths whatever module loads first", async () => {
    vi.resetModules();
    await import("../../src/http/routes/sealed.js");
    const { OPERATIONS_PATH } = await import("../../src/http/routes/sealed-operations.js");
    const { RELEASES_PATH } = await import("../../src/http/routes/sealed-releases.js");
    expect([OPERATIONS_PATH, RELEASES_PATH]).toEqual(["/v1/sealed/operations", "/v1/sealed/releases"]);
  });
});
