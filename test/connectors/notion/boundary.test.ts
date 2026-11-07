import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const DIR = new URL("../../../src/connectors/notion/", import.meta.url);
const FORBIDDEN = [/\/db\//, /\/domain\/sources(?:\.js)?["']/, /\/connectors\/runtime\/state(?:\.js)?["']/, /better-sqlite3/];

describe("notion connector boundary", () => {
  it("imports nothing that reaches the database or the runtime state", () => {
    const files = readdirSync(DIR).filter((name) => name.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const imports = readFileSync(new URL(file, DIR), "utf8").match(/from\s+["'][^"']+["']/g) ?? [];
      for (const line of imports) expect(FORBIDDEN.some((re) => re.test(line)), `${file}: ${line}`).toBe(false);
    }
  });
});
