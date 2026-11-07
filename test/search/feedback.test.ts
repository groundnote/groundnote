import { afterEach, describe, expect, it } from "vitest";
import { feedbackScopes, storeFeedback } from "../../src/search/feedback.js";
import { FeedbackRequest } from "../../src/search/schemas.js";
import { closeStores, NOW, type Stores } from "../support/db.js";
import { addRule, run, searchScopes } from "./support.js";

let stores: Stores;

afterEach(() => {
  closeStores(stores);
});

describe("storeFeedback", () => {
  it("stores one row per item in the ref's scope", async () => {
    const ctx = searchScopes();
    stores = ctx.stores;
    addRule(ctx.acme, { status: "confirmed" });
    addRule(ctx.beta, { scope: "beta", status: "confirmed" });
    const res = await run(stores, { scopes: ["acme", "beta"], cross_scope: true, text: "haken" });
    const request = FeedbackRequest.parse({
      bundles: [{ ref: "rule/acme-0001@2", verdict: "relevant" }],
      missing: ["rule/beta-0007@3"],
    });
    expect(feedbackScopes(request)).toEqual(["acme", "beta"]);

    const result = storeFeedback({ scopes: stores.scopes, now: () => NOW }, "service:1", res.search_id, request);
    expect(result).toEqual({ kind: "stored", stored: 2 });
    expect(ctx.acme.prepare("SELECT search_id, ref, verdict, given_by, given_at FROM feedback").all()).toEqual([
      { search_id: res.search_id, ref: "rule/acme-0001@2", verdict: "relevant", given_by: "service:1", given_at: NOW.toISOString() },
    ]);
    expect(ctx.beta.prepare("SELECT ref, verdict FROM feedback").all()).toEqual([
      { ref: "rule/beta-0007", verdict: "missing" },
    ]);
  });

  it("is not-found and stores nothing when a scope has no search with that id", async () => {
    const ctx = searchScopes();
    stores = ctx.stores;
    const res = await run(stores, { scopes: ["acme"], text: "haken" });
    const request = FeedbackRequest.parse({
      bundles: [{ ref: "rule/acme-0001@1", verdict: "irrelevant" }],
      missing: ["rule/beta-0001"],
    });
    const deps = { scopes: stores.scopes, now: () => NOW };
    expect(storeFeedback(deps, "service:1", res.search_id, request)).toEqual({ kind: "not-found" });
    expect(storeFeedback(deps, "service:1", "00000000-0000-4000-8000-000000000000", request)).toEqual({
      kind: "not-found",
    });
    expect(ctx.acme.prepare("SELECT count(*) AS n FROM feedback").get()).toEqual({ n: 0 });
  });

  it("is not-found for a search run by another grant, exactly like an unknown id", async () => {
    const ctx = searchScopes();
    stores = ctx.stores;
    addRule(ctx.acme, { status: "confirmed" });
    const res = await run(stores, { scopes: ["acme"], text: "haken" });
    const request = FeedbackRequest.parse({ bundles: [{ ref: "rule/acme-0001@2", verdict: "relevant" }], missing: [] });
    const deps = { scopes: stores.scopes, now: () => NOW };

    const foreign = storeFeedback(deps, "service:2", res.search_id, request);
    const unknown = storeFeedback(deps, "service:2", "00000000-0000-4000-8000-000000000000", request);
    expect(foreign).toEqual({ kind: "not-found" });
    expect(foreign).toEqual(unknown);
    expect(ctx.acme.prepare("SELECT count(*) AS n FROM feedback").get()).toEqual({ n: 0 });
    expect(storeFeedback(deps, "service:1", res.search_id, request)).toEqual({ kind: "stored", stored: 1 });
  });

  it("rejects an empty request at the schema", () => {
    stores = searchScopes().stores;
    expect(FeedbackRequest.safeParse({ bundles: [], missing: [] }).success).toBe(false);
  });
});
