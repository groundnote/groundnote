import { afterEach, describe, expect, it } from "vitest";
import { bearerIdentity } from "../../src/db/ops-store.js";
import { capIssues, MAX_ISSUES } from "../../src/domain/schemas.js";
import { newServiceToken } from "../../src/ops/app.js";
import { jamieRequest } from "../domain/sources-fixtures.js";
import { accessApp, type AppFixture } from "./fixture.js";

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

describe("capIssues (architecture.md 6.6, D429)", () => {
  const issues = (n: number): { path: string[] }[] => Array.from({ length: n }, (_, i) => ({ path: [String(i)] }));

  it("leaves exactly 20 issues as they are, without a count", () => {
    expect(capIssues({ message: "m", issues: issues(20) })).toEqual({ message: "m", issues: issues(20) });
  });

  it("keeps the first 20 of 21 and adds the count and truncated", () => {
    expect(capIssues({ issues: issues(21) })).toEqual({ issues: issues(20), issues_total: 21, truncated: true });
  });

  it("leaves an answer without issues alone", () => {
    expect(capIssues({ message: "m" })).toEqual({ message: "m" });
  });
});

describe("400 validation-failed lists at most 20 issues (architecture.md 6.6, D429)", () => {
  it("a body of 20 000 segments with many invalid fields each gets a small answer with the count", async () => {
    const f = await accessApp();
    fixtures.push(f);
    const token = newServiceToken();
    f.stores.ops.createGrant({ kind: "service", auth: "bearer", identity: bearerIdentity(token), scopes: ["acme"], rights: ["propose"], label: null });
    const segment = { start_s: "x", speaker: 1, text: 1, heading_path: "x", a: 1, b: 1, c: 1 };
    const body = JSON.stringify(jamieRequest({ segments: Array.from({ length: 20_000 }, () => segment) }));
    const response = await f.app.request("/v1/sources", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body,
    });
    const text = await response.text();
    expect(response.status).toBe(400);
    expect(Buffer.byteLength(text)).toBeLessThan(16 * 1024);
    const answer = JSON.parse(text) as { error: string; issues: unknown[]; issues_total: number; truncated: boolean };
    expect(answer.error).toBe("validation-failed");
    expect(answer.issues).toHaveLength(MAX_ISSUES);
    expect(answer.issues_total).toBeGreaterThanOrEqual(20_000 * 5);
    expect(answer.truncated).toBe(true);
  });
});
