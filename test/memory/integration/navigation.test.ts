import { describe, expect, it } from "vitest";
import { viewSetup } from "../../approval/knowledge/support.js";

describe("the approval overview leads to the new pages of each scope", () => {
  it("links knowledge and people of every scope, and both pages open", async () => {
    const s = await viewSetup({ scopes: ["acme"], rights: ["read", "decide"] });
    const overview = await s.page("/approval");
    const knowledge = "/approval/knowledge?scope=acme";
    const identity = "/approval/identity?scope=acme";
    expect(overview).toContain(`href="${knowledge}"`);
    expect(overview).toContain(`href="${identity}"`);
    expect(overview).toContain('aria-label="More in acme"');
    await s.page(knowledge);
    await s.page(identity);
  });
});
