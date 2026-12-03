import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CHANNELS } from "../../src/config/channels.js";
import { parseConfig } from "../../src/config/file.js";
import { notConnected } from "../../src/knowledge/connected.js";
import { validConfig } from "../support/config.js";

const DOC = join(import.meta.dirname, "../../docs/configuration.md");

/** The `json` block of docs/configuration.md that shows `connected_externally`; it is a fragment, `"scopes": [...]`. */
function documentedScopes(): unknown[] {
  const blocks = [...readFileSync(DOC, "utf8").matchAll(/^```json\n([\s\S]*?)^```$/gm)].map((match) => match[1] ?? "");
  const block = blocks.find((text) => text.includes("connected_externally"));
  expect(block, "docs/configuration.md shows connected_externally in a json block").toBeDefined();
  return (JSON.parse(`{${block ?? ""}}`) as { scopes: unknown[] }).scopes;
}

describe("connected_externally in docs/configuration.md (channel interface C3)", () => {
  it("the documented scope entry is a valid groundnote.json scope and leaves its channel out of not_connected", () => {
    const base = validConfig() as { scopes: unknown[] };
    const parsed = parseConfig({ ...base, scopes: [...base.scopes, ...documentedScopes()] });
    const sales = parsed.scopes.find((scope) => scope.name === "sales");
    expect(sales?.connected_externally).toEqual(["outlook"]);
    expect(notConnected(parsed, ["sales"])).toEqual(CHANNELS.filter((channel) => channel !== "outlook"));
  });
});
