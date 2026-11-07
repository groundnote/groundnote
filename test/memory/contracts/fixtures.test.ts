import { describe, expect, it } from "vitest";
import { ENTRY_KINDS } from "../../../src/contracts/kinds.js";
import { fixtureFiles, fixtureText, INJECTION_SOURCES } from "../../fixtures/contracts/index.js";

const ADDRESS = /[A-Za-z0-9._+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g;
const URL_HOST = /https?:\/\/([A-Za-z0-9.-]+)/g;

describe("the fixture files", () => {
  const files = fixtureFiles();

  it("hold all kinds and injection sources", () => {
    expect(files).toEqual(expect.arrayContaining(ENTRY_KINDS.map((kind) => `kinds/${kind}.json`)));
    expect(files).toEqual(expect.arrayContaining(INJECTION_SOURCES.map((source) => `injection/${source}.json`)));
  });

  it.each(files)("%s names no real address or host", (file) => {
    const text = fixtureText(file);
    expect(new Set([...text.matchAll(ADDRESS)].map((m) => m[1]?.toLowerCase()).filter((d) => d !== "example.org"))).toEqual(new Set());
    expect(new Set([...text.matchAll(URL_HOST)].map((m) => m[1]?.toLowerCase()).filter((h) => h !== "example.org"))).toEqual(new Set());
  });
});
