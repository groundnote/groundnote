import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bearerIdentity } from "../../src/db/ops-store.js";
import { SOURCE_CONFLICT_MESSAGE } from "../../src/http/routes/sources.js";
import { newServiceToken } from "../../src/ops/app.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { authHeaders, expectContract, fuzzApp, send, type FuzzApp } from "./support.js";

// A repeat of a stored source must not tell the caller anything about the stored one: not who
// stored it, not what differs, not its id. Every conflict gets the same body (contract 6.2).
describe("source conflicts are generic", () => {
  let f: FuzzApp;
  let other: string;

  beforeAll(async () => {
    f = fuzzApp();
    other = newServiceToken();
    f.stores.ops.createGrant({ kind: "service", auth: "bearer", identity: bearerIdentity(other), scopes: ["acme"], rights: ["read", "propose"], label: null });
    f.secrets.push(other);
    const first = await send(f.app, "/v1/sources", { method: "POST", headers: authHeaders(f.token), body: JSON.stringify(mailRequest()) });
    expect(first.response.status).toBe(201);
  });
  afterAll(() => {
    f.close();
  });

  it("answers every conflicting repeat with the one generic source-conflict body", async () => {
    const stored = mailRequest();
    const source = stored.source as Record<string, unknown>;
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.constantFrom("title", "sender", "thread", "occurred_at", "text", "none"),
        fc.string({ minLength: 1, maxLength: 40 }),
        async (fromOther, field, value) => {
          const changed =
            field === "none"
              ? stored
              : field === "text"
                ? { ...stored, text: `${String(stored.text)} ${value}` }
                : { ...stored, source: { ...source, [field]: field === "occurred_at" ? "2026-04-01T08:00:00Z" : field === "thread" ? "mail:<other@example.org>" : value } };
          const sent = await send(f.app, "/v1/sources", {
            method: "POST",
            headers: authHeaders(fromOther ? other : f.token),
            body: JSON.stringify(changed),
          });
          expectContract(sent, f, [200, 201]);
          if (sent.response.status !== 409) return;
          expect(JSON.parse(sent.text)).toEqual({ error: "source-conflict", message: SOURCE_CONFLICT_MESSAGE });
          expect(sent.text).not.toContain("abc@example.org");
          expect(sent.text).not.toContain("feeder");
        },
      ),
      { numRuns: 120 },
    );
  });

  it("gives another feeder the same conflict body as the original feeder when the thread differs", async () => {
    const stored = mailRequest();
    const rethreaded = { ...stored, source: { ...(stored.source as object), thread: "mail:<moved@example.org>" } };
    const own = await send(f.app, "/v1/sources", { method: "POST", headers: authHeaders(f.token), body: JSON.stringify(rethreaded) });
    const headers = authHeaders(other);
    await send(f.app, "/v1/sources", { method: "POST", headers, body: JSON.stringify(stored) });
    const foreign = await send(f.app, "/v1/sources", { method: "POST", headers, body: JSON.stringify(rethreaded) });
    expect(own.response.status).toBe(409);
    expect(foreign.response.status).toBe(409);
    expect(foreign.text).toBe(own.text);
  });
});
