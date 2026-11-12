import { describe, expect, it } from "vitest";
import { NOW } from "../support/db.js";
import { run, SETTINGS } from "./support.js";
import { fakeCheck, fourPages, loggedCheck, passageHeads, withCheck } from "./passage-fixtures.js";

/** A check port that never answers, timed against a fixed limit: runs in `timed` (vitest.config.ts). */

describe("the check before quoting (D408)", () => {
  it("a port that does not answer within its time limit leaves every asked head failed: timeout", async () => {
    const w = fourPages();
    const port = fakeCheck(() => new Promise<never>(() => undefined), 3, 200);
    const started = Date.now();
    const r = await run(w.stores, { scopes: ["acme"], text: "Haken" }, NOW, SETTINGS, undefined, { output: withCheck(port) });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(passageHeads(r).map((h) => (h.freshness.state === "checked" || h.freshness.state === "stale" ? h.freshness.state : `${h.freshness.state}:${h.freshness.reason}`))).toEqual(["failed:timeout", "failed:timeout", "failed:timeout", "unchecked:beyond-limit"]);
    expect(r.stages.check).toMatchObject({ state: "failed", reason: "timeout" });
    expect(loggedCheck(w, r.search_id)).toMatchObject({ state: "failed", reason: "timeout" });
  });
});
