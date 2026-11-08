import { afterEach, describe, expect, it } from "vitest";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { approval, closeRefreshers, refresher } from "./refresh-fixture.js";

const NOTION = "notion:0f1e2d3c-4b5a-4968-8776-655443322110";
const QUOTE = "Bei schwarzen Haken immer erst die Lieferzeit abfragen";

function page(path: string[]): SourceRequest {
  return SourceRequest.parse({
    scope: "acme",
    source: { kind: "notion", id: NOTION, title: "Lieferanten", occurred_at: "2026-11-02T08:00:00.000Z", sender: null, link: null },
    segments: [{ start_s: 0, speaker: null, text: `${QUOTE}.`, heading_path: path }],
    attachments: [],
  });
}

afterEach(closeRefreshers);

describe("a version that only moves heading paths (D402)", () => {
  it("checks no rule again: the refresh is empty and the rule keeps its version and checks", () => {
    const r = refresher(approval("manual"), page(["Einkauf"]));
    const id = r.propose({ source: { kind: "notion", id: NOTION, quote: QUOTE, link: null }, speaker: null });
    const before = { versions: r.versions(id), checks: r.checks(id) };
    const result = r.store(page(["Lieferanten"]));
    if (!result.ok) throw new Error(result.conflict);
    expect(result.refresh).toMatchObject({ version_before: 1, version_after: 2, changes: ["headings"], rules: [], wroteVersions: false });
    expect({ versions: r.versions(id), checks: r.checks(id) }).toEqual(before);
  });

  it("a changed text on the same page still checks the rule", () => {
    const r = refresher(approval("manual"), page(["Einkauf"]));
    const id = r.propose({ source: { kind: "notion", id: NOTION, quote: QUOTE, link: null }, speaker: null });
    const changed = SourceRequest.parse({ ...page(["Einkauf"]), segments: [{ start_s: 0, speaker: null, text: "Ganz anderer Text.", heading_path: ["Einkauf"] }] });
    const result = r.store(changed);
    if (!result.ok) throw new Error(result.conflict);
    expect(result.refresh?.rules.map((rule) => rule.ref.split("@")[0])).toEqual([`rule/${id}`]);
  });
});
