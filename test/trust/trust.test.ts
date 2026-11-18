import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, describe, expect, it } from "vitest";
import { INSTRUCTIONS } from "../../src/mcp/instructions.js";
import { MANDATORY_EXCEPTIONS } from "../../src/config/approval.js";
import { TRUST_LIMIT } from "../../src/trust/schemas.js";
import { HELD_EXCEPTIONS, orderByTrust } from "../../src/trust/level.js";
import { isPassageHead } from "../../src/search/schemas.js";
import { ANNA, approval, closeRefreshers, jamieSource, meeting, refresher } from "../decision/policy/refresh-fixture.js";
import { callTool, mcpClient, structured } from "../e2e/stack.js";
import { accessApp, AUD, body, type AppFixture } from "../http/fixture.js";
import { postProposal, proposalBody, serviceBearer, storeSources } from "../http/proposal-fixtures.js";
import { addClassification, addRule, run, searchScopes } from "../search/support.js";

/* V1 of architecture.md §17.10: default view and marking. Test data is invented. */

describe("default view holds every mandatory exception (§17.2, D445)", () => {
  it("derives the held exceptions from MANDATORY_EXCEPTIONS, so a new one is held without a change", () => {
    expect(HELD_EXCEPTIONS).toBe(MANDATORY_EXCEPTIONS);
  });

  it.each([...MANDATORY_EXCEPTIONS])("keeps a proposal with %s out by default and shows it, marked, with include_proposals: true", async (exception) => {
    const { stores, acme } = searchScopes();
    const id = addRule(acme, { status: "proposed" });
    addClassification(acme, id, [exception]);
    expect((await run(stores, { scopes: ["acme"], text: "haken" })).bundles).toEqual([]);
    const asked = await run(stores, { scopes: ["acme"], text: "haken", include_proposals: true });
    expect(asked.bundles.map((b) => (isPassageHead(b.head) ? null : [b.head.ref, b.head.trust.level]))).toEqual([[`rule/${id}@1`, "unconfirmed"]]);
  });
});

describe("a proposal is never shown unmarked (§17.2 Marking)", () => {
  it.each([{}, { include_proposals: true }])("names a proposal only as a marked head, never in a group (%o)", async (extra) => {
    const { stores, acme } = searchScopes();
    const shared = [{ kind: "product", name: "Series 42", ref: null }];
    addRule(acme, { status: "confirmed", statement: "Black hooks ship in boxes of ten.", keywords: ["haken"], relations: shared });
    const proposal = addRule(acme, { status: "proposed", statement: "Rails need a delivery date.", keywords: ["schiene"], quote: "Schienen brauchen einen Liefertermin.", relations: shared });
    addClassification(acme, proposal);
    const answer = await run(stores, { scopes: ["acme"], text: "haken", ...extra });
    const heads = answer.bundles.map((b) => b.head);
    expect(heads.map((h) => h.ref)).toEqual(["rule/acme-0001@2"]);
    const named = answer.bundles.flatMap((b) => b.groups.flatMap((g) => g.entries.map((e) => e.ref)));
    expect(named.filter((ref) => ref.startsWith(`rule/${proposal}`))).toEqual([]);

    const both = await run(stores, { scopes: ["acme"], terms: ["haken", "schiene"], ...extra });
    for (const head of both.bundles.map((b) => b.head)) {
      if (!isPassageHead(head) && head.status === "proposed") expect(head.trust.level).toBe("unconfirmed");
    }
    expect(both.bundles.flatMap((b) => b.groups.flatMap((g) => g.entries.map((e) => e.ref))).filter((ref) => ref.startsWith(`rule/${proposal}`))).toEqual([]);
  });
});

const fixtures: AppFixture[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const f of fixtures.splice(0)) f.close();
  closeRefreshers();
});

const UNCONFIRMED = { level: "unconfirmed", basis: null, conflicts: [] };
const MARKER = "trust: unconfirmed, hint only";

describe("the default request mixes the levels (§17.2, R4)", () => {
  const SAID = ["Paletten gehen immer über das Lager Nord raus.", "Für Paletten gilt eine Abholung nur dienstags.", "Leere Paletten nimmt der Fahrer gleich wieder mit."];

  it("returns a person-confirmed, a policy-adopted and an unconfirmed head, confirmed first, each with its trust", async () => {
    // One adoption a day: the first is adopted by the policy, the other two wait (`daily-limit`, no mandatory exception).
    const r = refresher(approval("autonomous", { max_auto_per_day: 1 }), jamieSource(meeting(ANNA.name, SAID.join(" "))));
    const [policy, person, open] = SAID.map((quote, i) =>
      r.propose({ statement: `Paletten-Regel ${String(i + 1)}: ${quote}`, source: { kind: "jamie", id: "jamie:m-7", quote, timestamp_s: 120, link: null }, speaker: ANNA.name, relations: [], keywords: ["paletten"] }),
    );
    r.person(person ?? "", "confirm", 1);
    expect([policy, person, open].map((id) => r.status(id ?? ""))).toEqual(["confirmed", "confirmed", "proposed"]);
    expect(r.classifications(open ?? "").map((c) => c.exceptions)).toEqual(["[]"]);

    const answer = await run(r.stores, { scopes: ["acme"], text: "Paletten" });
    const heads = answer.bundles.map((b) => (isPassageHead(b.head) ? null : [b.head.ref, b.head.trust]));
    expect(heads.slice(0, 2)).toEqual(
      expect.arrayContaining([
        [`rule/${policy ?? ""}@2`, { level: "confirmed", basis: "policy", conflicts: [] }],
        [`rule/${person ?? ""}@2`, { level: "confirmed", basis: "person", conflicts: [] }],
      ]),
    );
    expect(heads.slice(2)).toEqual([[`rule/${open ?? ""}@1`, UNCONFIRMED]]);
  });
});

describe("order after the limit (§17.2)", () => {
  it("lets the limit choose by relevance, then puts confirmed before unconfirmed", async () => {
    const { stores, acme } = searchScopes();
    addClassification(acme, addRule(acme, { status: "proposed", statement: "Black hooks: ask the delivery time first.", keywords: ["haken", "lieferzeit", "schwarz"] }));
    addRule(acme, { status: "confirmed", statement: "Hooks ship in boxes of ten.", keywords: ["haken"] });
    const text = "schwarze Haken Lieferzeit";

    const one = await run(stores, { scopes: ["acme"], text, limit: 1 });
    expect(one.bundles.map((b) => b.head.ref)).toEqual(["rule/acme-0001@1"]);

    const two = await run(stores, { scopes: ["acme"], text, limit: 2 });
    expect(two.bundles.map((b) => (isPassageHead(b.head) ? null : [b.head.ref, b.head.trust]))).toEqual([
      ["rule/acme-0002@2", { level: "confirmed", basis: "person", conflicts: [] }],
      ["rule/acme-0001@1", UNCONFIRMED],
    ]);
  });

  it("is a stable partition and leaves a bundle without a level in its place", () => {
    const items = [
      { id: "p1", level: "unconfirmed" },
      { id: "page", level: null },
      { id: "c1", level: "confirmed" },
      { id: "x1", level: "conflict" },
      { id: "c2", level: "confirmed" },
    ] as const;
    expect(orderByTrust(items, (i) => i.level).map((i) => i.id)).toEqual(["c1", "page", "c2", "p1", "x1"]);
  });
});

interface Setup {
  f: AppFixture;
  token: string;
  mcp: Client;
}

async function autonomous(): Promise<Setup> {
  const f = await accessApp(["acme"], { config: { approval: { mode: "autonomous" }, limits: { requests_per_minute: 1000 } } });
  fixtures.push(f);
  storeSources(f);
  const { token } = serviceBearer(f);
  f.person("anna@example.org", ["acme"], ["read", "propose"]);
  const mcp = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.mcp }) });
  clients.push(mcp);
  // acme-0001 auto-adopted by the policy, acme-0002 waits for a person (it supersedes a rule).
  expect((await postProposal(f, token, proposalBody())).status).toBe(201);
  const waiting = await postProposal(f, token, proposalBody({ statement: "Ask for the delivery time and the colour before ordering black hooks.", supersedes: "acme-0001" }));
  expect(await body(waiting)).toMatchObject({ adoption: "review" });
  return { f, token, mcp };
}

// acme-0002 supersedes a rule (`contradiction`, a mandatory exception): the default view holds it, so these ask for it
// explicitly. From V2 it is in conflict with the rule it supersedes (§17.2 c3); that rule is not lowered by it.
const WORDS = { scopes: ["acme"], text: "Lieferzeit schwarze Haken", include_proposals: true };
const CONFLICT = { level: "conflict", basis: null, conflicts: ["rule/acme-0001@2"] };
const CONFLICT_MARKER = "trust: conflict with rule/acme-0001@2, hint only";
const EXPECTED = [
  ["rule/acme-0001@2", { level: "confirmed", basis: "policy", conflicts: [] }],
  ["rule/acme-0002@1", CONFLICT],
];

describe("trust over HTTP and MCP (§17.10 V1)", () => {
  it("POST /v1/search gives each head trust and basis, confirmed first; the default view holds the contradicting proposal", async () => {
    const s = await autonomous();
    const searchWith = async (request: object): Promise<unknown[]> => {
      const response = await s.f.app.request("/v1/search", {
        method: "POST",
        headers: { authorization: `Bearer ${s.token}`, "content-type": "application/json" },
        body: JSON.stringify(request),
      });
      expect(response.status).toBe(200);
      const { bundles } = (await body(response)) as { bundles: { head: { ref: string; trust: unknown } }[] };
      return bundles.map((b) => [b.head.ref, b.head.trust]);
    };
    expect(await searchWith(WORDS)).toEqual(EXPECTED);
    expect(await searchWith({ ...WORDS, include_proposals: undefined })).toEqual(EXPECTED.slice(0, 1));

    const read = await s.f.app.request("/v1/rules/acme-0002", { headers: { authorization: `Bearer ${s.token}` } });
    expect(((await body(read)) as { bundle: { head: { trust: unknown } } }).bundle.head.trust).toEqual(CONFLICT);
  });

  it("search_rules (compact and full) carries trust, marks the conflicting bundle with its refs and puts TRUST_LIMIT on top once", async () => {
    const s = await autonomous();
    for (const detail of ["compact", "full"]) {
      const result = await callTool(s.mcp, "search_rules", { ...WORDS, detail });
      const { bundles } = structured(result) as { bundles: { head: { ref: string; trust: unknown } }[] };
      expect(bundles.map((b) => [b.head.ref, b.head.trust])).toEqual(EXPECTED);
      const text = (result.content[0] as { text: string }).text;
      const lines = text.split("\n");
      expect(lines[1]).toBe(TRUST_LIMIT);
      expect(lines.filter((l) => l === TRUST_LIMIT)).toHaveLength(1);
      expect(lines.filter((l) => l.startsWith("trust: "))).toEqual([CONFLICT_MARKER]);
      // the marker stands right before the conflicting bundle, never before the confirmed one
      expect(lines[lines.indexOf(CONFLICT_MARKER) + 1]?.startsWith("bundles[1].")).toBe(true);
      expect(text).toContain("bundles[1].head.trust.level: conflict");
      expect(text).toContain("bundles[0].head.trust.basis: policy");
    }
  });

  it("read_rule marks a conflicting rule with its refs; a confirmed one carries no marker and no TRUST_LIMIT", async () => {
    const s = await autonomous();
    const proposed = (await callTool(s.mcp, "read_rule", { ref: "rule/acme-0002" })).content[0] as { text: string };
    expect(proposed.text.split("\n").slice(1, 3)).toEqual([TRUST_LIMIT, CONFLICT_MARKER]);
    const confirmed = (await callTool(s.mcp, "read_rule", { ref: "rule/acme-0001" })).content[0] as { text: string };
    expect(confirmed.text).not.toContain(MARKER);
    expect(confirmed.text).not.toContain(TRUST_LIMIT);
    expect(confirmed.text).toContain("bundle.head.trust.level: confirmed");
  });

  it("carries TRUST_LIMIT verbatim in search_rules, read_rule and the server instructions (invariant 17.1.6)", async () => {
    const s = await autonomous();
    const { tools } = await s.mcp.listTools();
    for (const name of ["search_rules", "read_rule"]) expect(tools.find((t) => t.name === name)?.description).toContain(TRUST_LIMIT);
    expect(s.mcp.getInstructions()).toBe(INSTRUCTIONS);
    expect(INSTRUCTIONS.endsWith(` ${TRUST_LIMIT}`)).toBe(true);
  });
});
