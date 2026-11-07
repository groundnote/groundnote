import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(import.meta.dirname, "..", "fixtures", "feeders");

describe("recordings of the feeders", () => {
  it("name only addresses and hosts of example.org and example.com", () => {
    const files = readdirSync(DIR, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(DIR.length + 1));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = readFileSync(join(DIR, file), "utf8");
      for (const [, domain] of text.matchAll(/[\w.+-]+@([\w.-]+)/g)) {
        expect(domain?.toLowerCase(), file).toMatch(/^example\.(org|com)$/);
      }
      for (const [, host] of text.matchAll(/https?:\/\/([\w.-]+)/g)) {
        expect(host?.toLowerCase(), file).toMatch(/(^|\.)example\.(org|com)$/);
      }
    }
  });
});
