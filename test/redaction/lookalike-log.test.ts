import { afterEach, describe, expect, it } from "vitest";
import { describeTarget, scrubbedLogRows } from "../../src/redaction/purge.js";
import { closeStores, insert } from "../support/db.js";
import { graphFixture, seedEntity, type GraphFixture } from "../graph/support.js";

const fixtures: GraphFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) closeStores(f.stores);
});

function logged(f: GraphFixture, id: string, term: string): void {
  insert(f.db, "search_log", { id, at: "2026-11-05T12:00:00Z", grant_id: "person:1", channel: "mcp", operation: "search", outcome: 200, cross_scope: 0, refs: "[]", terms: JSON.stringify([term]), variants: "[]", stages: "[]" });
}

describe("a redacted name leaves the search log in the spelling it was searched in", () => {
  it.each([
    ["ИВАН", "иван"],
    ["Семёнов", "семенов"],
    ["иван", "ИВАН"],
  ])("%s takes %s with it", (name, term) => {
    const f = graphFixture();
    fixtures.push(f);
    const id = seedEntity(f.db, { name });
    logged(f, "s1", term);
    logged(f, "s2", "Vertrieb");
    expect(scrubbedLogRows(f.db, [describeTarget(f.db, `entity/${id}`)])).toEqual(["s1"]);
  });
});
