import { describe, expect, it } from "vitest";
import { accessApp, AUD } from "../http/fixture.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { run, stdinOf, URL_BASE } from "./support/cli-harness.js";

/** The CLI against the real in-process app: paths, queries and bodies of cli-routes.ts match the server. */
describe("CLI round trip against the HTTP app", () => {
  it("creates, resolves and walks an entity, proposes a rule and searches, as a person with an api Access JWT", async () => {
    const f = await accessApp();
    f.person("anna@example.org", ["acme"], ["read", "propose"]);
    const jwt = await f.sign({ email: "anna@example.org" }, { aud: AUD.api });
    const fetchApp: typeof fetch = (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return Promise.resolve(f.app.request(`${url.pathname}${url.search}`, init));
    };
    const env = { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_API_ACCESS_JWT: jwt };
    const cli = async (argv: string[]) => {
      const r = await run([...argv, "--json"], { env, fetch: fetchApp });
      expect([r.code, r.err], argv.join(" ")).toEqual([0, ""]);
      expect(r.out).not.toContain(jwt);
      return JSON.parse(r.out) as Record<string, unknown>;
    };
    const status = await cli(["status"]);
    expect(status).toMatchObject({ scopes: expect.any(Array) as unknown });
    expect(await cli(["scopes"])).toEqual(status.scopes);
    const created = (await cli(["entity", "create", "--scope", "acme", "--type", "department", "--name", "Sales North", "--top"])) as { entity: { id: string } };
    const id = created.entity.id;
    expect(JSON.stringify(await cli(["entity", "resolve", "--scope", "acme", "Sales North"]))).toContain(id);
    expect(await cli(["entity", "path", id])).toMatchObject({ path: expect.any(Array) as unknown });
    await cli(["entity", "tree", id, "--depth", "2"]);
    await cli(["entity", "list", "--scope", "acme"]);
    await cli(["link", "list", "--scope", "acme", "--ref", `entity/${id}`, "--grouped"]);
    const proposed = await cli([
      "propose", "--scope", "acme", "--kind", "rule", "--statement", "Schwarze Haken: immer erst die Lieferzeit abfragen",
      "--source-kind", "manual", "--quote", "immer erst die Lieferzeit abfragen", "--no-link", "--no-speaker", "--said-at", "2026-11-04T09:12:34Z", "--valid-from", "2026-11-04", "--keyword", "haken",
    ]);
    expect(proposed).toMatchObject({ approval_url: expect.any(String) as unknown });
    expect(JSON.stringify(await cli(["proposals", "list", "--scope", "acme"]))).toContain("Lieferzeit");
    const refs = (answer: Record<string, unknown>): unknown => (answer.bundles as { head: { ref: string } }[]).map((b) => b.head.ref);
    expect(refs(await cli(["search", "Lieferzeit Haken", "--scope", "acme", "--include-proposals"]))).toEqual(["rule/acme-0001@1"]);
    expect(refs(await cli(["search", "Lieferzeit Haken", "--scope", "acme", "--confirmed-only"]))).toEqual([]);
    const both = await run(["search", "Haken", "--scope", "acme", "--include-proposals", "--confirmed-only"], { env, fetch: fetchApp });
    expect(both).toMatchObject({ code: 2, err: expect.stringContaining("--confirmed-only sets include_proposals") as unknown });
    const mail = JSON.stringify(mailRequest());
    const stored = await run(["sources", "add", "--body", "-", "--json"], { env, fetch: fetchApp, stdin: stdinOf(mail) });
    expect(stored.code).toBe(0);
    expect(JSON.parse(stored.out)).toMatchObject({ created: true });
    const repeat = await run(["sources", "add", "--body", "-", "--json"], { env, fetch: fetchApp, stdin: stdinOf(mail) });
    expect([repeat.code, JSON.parse(repeat.out)]).toMatchObject([0, { created: false }]);
    expect(await cli(["sources", "get", "mail:<abc@example.org>", "--scope", "acme", "--include", "text"])).toMatchObject({ fulltext_sha256: expect.any(String) as unknown });
    const missing = await run(["get", "acme-0999"], { env, fetch: fetchApp });
    expect(missing).toMatchObject({ code: 1, out: "", err: expect.stringMatching(/^not-found: /) as unknown });
    f.close();
  });
});
