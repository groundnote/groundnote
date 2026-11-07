import { describe, expect, it } from "vitest";
import { serviceBearer } from "../../http/proposal-fixtures.js";
import { viewSetup } from "../../approval/knowledge/support.js";

describe("the gap report counts what the search route logged as a lookup only (output + view)", () => {
  it("shows a lookup that found nothing, never a message search or one without a named purpose", async () => {
    const s = await viewSetup({ scopes: ["acme"], rights: ["read", "decide"] });
    const { token } = serviceBearer(s.f, ["acme"], ["read"]);
    const search = async (text: string, purpose?: "lookup" | "message") => {
      const res = await s.f.app.request("/v1/search", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ scopes: ["acme"], text, ...(purpose === undefined ? {} : { purpose }) }),
      });
      expect(res.status).toBe(200);
    };
    await search("Lieferzeit Kühlschrank", "lookup");
    await search("Rabattstaffel Zubehör", "message");
    await search("Garantieverlängerung");
    const page = await s.page("/approval/knowledge/gaps?scope=acme");
    expect(page).toMatch(/lieferzeit/i);
    expect(page).not.toMatch(/rabattstaffel/i);
    expect(page).not.toMatch(/garantieverl/i);
  });
});
