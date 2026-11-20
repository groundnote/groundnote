import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, describe, expect, it } from "vitest";
import type { Bundle } from "../../src/search/schemas.js";
import { SearchResponse } from "../../src/search/schemas.js";
import {
  AUD,
  callTool,
  decisionForm,
  json,
  mcpClient,
  otherKey,
  PUBLIC_URL,
  startStack,
  structured,
  type Stack,
} from "./stack.js";
import { UNAUTHORIZED_REMEDY } from "../../src/http/errors.js";

const ANNA = "anna@example.org";
const QUOTE = "bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen";
const CUSTOMER_TEXT = "Haken in RAL 9005, tiefschwarz";
const MEETING = "jamie:weekly-2026-03-12";
const MEETING_TITLE = `Weekly Einkauf <Lager & "Co">`;
const MEETING_LINK = "https://jamie.example/weekly-2026-03-12";
const TOOLS = [
  "entity_create",
  "entity_knowledge",
  "entity_move",
  "entity_path",
  "entity_resolve",
  "entity_tree",
  "entity_update",
  "link_list",
  "link_propose",
  "open_items",
  "open_proposals",
  "propose_rule",
  "provenance",
  "read_rule",
  "rule_ask_operator",
  "rule_attest",
  "rule_retract",
  "scopes",
  "sealed_create",
  "sealed_list",
  "sealed_operation_propose",
  "sealed_release",
  "sealed_release_status",
  "sealed_resolve",
  "search_rules",
  "timeline",
  "trust_weekly",
];
const RESOURCE_METADATA = `resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource"`;

const stacks: Stack[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const s of stacks.splice(0)) await s.close();
});

interface World {
  stack: Stack;
  mcp: Client;
  feederToken: string;
  /** Credentials of the approval channel: the aud_approval JWT Access puts on every request. */
  approval: Record<string, string>;
}

async function detailPage(stack: Stack, credentials: Record<string, string>, id: string): Promise<string> {
  const response = await stack.app.request(`/approval/rules/${id}`, { headers: credentials });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toMatch(/^text\/html/);
  return response.text();
}

/** Submits the page's form for `decision` as a browser would: every field as rendered, `fill` typed in. */
async function submit(
  stack: Stack,
  credentials: Record<string, string>,
  page: string,
  decision: string,
  fill: Record<string, string> = {},
): Promise<Response> {
  const form = decisionForm(page, decision);
  const fields = new URLSearchParams(form.fields.map(([name, value]): [string, string] => [name, fill[name] ?? value]));
  return stack.app.request(form.action, {
    method: "POST",
    headers: { ...credentials, "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL },
    body: fields.toString(),
  });
}

/** Steps 1 and 2: the operator sets up scope and grants over the ops listener, a feeder stores the meeting. */
async function world(): Promise<World> {
  const stack = await startStack("cloudflare-access");
  stacks.push(stack);

  const scope = await stack.ops("/ops/scopes", { name: "acme" });
  expect(scope.status).toBe(201);
  const person = await stack.ops("/ops/grants", { kind: "person", email: ANNA, scopes: ["acme"], rights: ["read", "propose", "decide"] });
  expect(person.status).toBe(201);
  const feeder = await stack.ops("/ops/grants", { kind: "service", auth: "bearer", scopes: ["acme"], rights: ["read", "propose"], label: "jamie feeder" });
  expect(feeder.status).toBe(201);
  const feederToken = String((await json(feeder)).token);
  expect(feederToken).toMatch(/^gn_[A-Za-z0-9_-]{43}$/);

  const stored = await stack.app.request("/v1/sources", {
    method: "POST",
    headers: { authorization: `Bearer ${feederToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      scope: "acme",
      source: { kind: "jamie", id: MEETING, title: MEETING_TITLE, occurred_at: "2026-03-12T09:00:00Z", sender: null, link: MEETING_LINK },
      segments: [
        { start_s: 0, speaker: "Anna", text: "Guten Morgen, wir fangen mit den Bestellungen an." },
        { start_s: 610, speaker: "Bob", text: "Die Schrauben sind diese Woche angekommen." },
        { start_s: 1062, speaker: "Anna", text: `Und noch etwas: ${QUOTE}, sonst warten die Monteure.` },
        { start_s: 1350, speaker: "Bob", text: "Gut, dann machen wir weiter mit dem Lager." },
      ],
      attachments: [],
    }),
  });
  expect(stored.status).toBe(201);
  expect(await json(stored)).toEqual({ created: true, id: MEETING, version: 1 });

  const mcp = await mcpClient(stack.app, { "cf-access-jwt-assertion": await stack.sign(ANNA, AUD.mcp) });
  clients.push(mcp);
  return { stack, mcp, feederToken, approval: { "cf-access-jwt-assertion": await stack.sign(ANNA, AUD.approval) } };
}

function proposal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scope: "acme",
    kind: "rule",
    statement: "Before ordering black hooks, ask the supplier for the delivery time.",
    source: { kind: "jamie", id: MEETING, quote: QUOTE, timestamp_s: 1062, link: `${MEETING_LINK}?t=1062` },
    said_at: "2026-03-12T09:14:00Z",
    speaker: "Anna",
    relations: [],
    keywords: ["Haken", "schwarz"],
    valid_from: "2026-03-12",
    supersedes: null,
    ...overrides,
  };
}

async function search(client: Client, args: Record<string, unknown>): Promise<SearchResponse> {
  const result = await callTool(client, "search_rules", { scopes: ["acme"], detail: "full", ...args });
  expect(result.isError).not.toBe(true);
  return SearchResponse.parse(structured(result));
}

function only(bundles: Bundle[]): Bundle {
  expect(bundles).toHaveLength(1);
  const [bundle] = bundles;
  if (bundle === undefined) throw new Error("no bundle");
  return bundle;
}

describe("E2E black hooks (cloudflare-access)", () => {
  it("stores the meeting, proposes via MCP, confirms via approval and finds the rule by the customer's words", async () => {
    const w = await world();

    const { tools } = await w.mcp.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(TOOLS);
    for (const tool of tools) expect(tool.name).not.toMatch(/confirm|reject|revoke|review|decide|decision|approve/);

    const created = await callTool(w.mcp, "propose_rule", proposal());
    expect(created.isError).not.toBe(true);
    expect(structured(created)).toMatchObject({
      ref: "rule/acme-0001@1",
      status: "proposed",
      quote_check: { checked: true },
      approval_url: `${PUBLIC_URL}/approval/rules/acme-0001`,
    });

    const before = await search(w.mcp, { text: CUSTOMER_TEXT, include_proposals: false });
    expect(before.bundles).toEqual([]);

    const page = await detailPage(w.stack, w.approval, "acme-0001");
    expect(page).toContain(`<blockquote lang="">${QUOTE}</blockquote>`);
    expect(page).toContain("“Weekly Einkauf &lt;Lager &amp; &quot;Co&quot;&gt;”");
    expect(page).not.toContain("<Lager");
    const decided = await submit(w.stack, w.approval, page, "confirm");
    expect(decided.status).toBe(303);
    expect(decided.headers.get("location")).toBe("/approval/rules/acme-0001?done=confirm");
    expect(await detailPage(w.stack, w.approval, "acme-0001")).toMatch(/version 2/);

    const after = await search(w.mcp, { text: CUSTOMER_TEXT });
    expect(after.stages.a.state).toBe("ran");
    expect(after.stages.b.state).toBe("off");
    expect(after.stages.c.state).toBe("off");
    expect(after.query.variants["~tiefschwarz"]).toEqual(expect.arrayContaining(["schwarz", "ral 9005"]));
    const bundle = only(after.bundles);
    expect(bundle.head.found_via).toContain("schwarz");
    const bySynonymOnly = await search(w.mcp, { text: "tiefschwarz" });
    expect(bySynonymOnly.bundles.map((b) => b.head.ref)).toEqual(["rule/acme-0001@2"]);
    expect(bundle.head).toMatchObject({
      ref: "rule/acme-0001@2",
      kind: "rule",
      scope: "acme",
      status: "confirmed",
      unconfirmed: false,
      title: "Before ordering black hooks, ask the supplier for the delivery time.",
      excerpt: QUOTE,
      source: { kind: "jamie", id: MEETING, quote: QUOTE, timestamp: "17:42", link: `${MEETING_LINK}?t=1062` },
    });
    expect(bundle.head.date.slice(0, 10)).toBe("2026-03-12");
    expect(bundle.groups.map((g) => g.kind)).toEqual(["source"]);
    expect(bundle.groups[0]).toMatchObject({
      count: 1,
      more: 0,
      entries: [{ ref: `source/${MEETING}`, kind: "meeting", title: MEETING_TITLE }],
    });
    expect(bundle.line).toMatch(/^Rule from 2026-03-12: Before ordering black hooks, ask the supplier for the delivery time\. — with 1 meeting; /);
  });

  it("never shows a rejected proposal, not even with include_proposals, and hides it on every read path", async () => {
    const w = await world();
    expect((await callTool(w.mcp, "propose_rule", proposal())).isError).not.toBe(true);
    const second = await callTool(
      w.mcp,
      "propose_rule",
      proposal({ statement: "Black hooks in RAL 9005 are always ordered without asking first.", keywords: ["Haken", "tiefschwarz"] }),
    );
    expect(structured(second)).toMatchObject({ ref: "rule/acme-0002@1", status: "proposed" });

    expect((await submit(w.stack, w.approval, await detailPage(w.stack, w.approval, "acme-0001"), "confirm")).status).toBe(303);
    const secondPage = await detailPage(w.stack, w.approval, "acme-0002");
    const rejected = await submit(w.stack, w.approval, secondPage, "reject", { reason: "contradicts the meeting" });
    expect(rejected.status).toBe(303);
    expect(rejected.headers.get("location")).toBe("/approval/rules/acme-0002?done=reject");
    expect(await detailPage(w.stack, w.approval, "acme-0002")).toContain("contradicts the meeting");

    for (const include_proposals of [false, true]) {
      const found = await search(w.mcp, { text: CUSTOMER_TEXT, include_proposals });
      expect(found.bundles.map((b) => b.head.ref)).toEqual(["rule/acme-0001@2"]);
      const byTerms = await search(w.mcp, { terms: ["tiefschwarz", "asking"], include_proposals });
      expect(byTerms.bundles.map((b) => b.head.ref)).not.toContainEqual(expect.stringContaining("acme-0002"));
    }

    for (const [tool, ref] of [
      ["read_rule", "rule/acme-0002"],
      ["read_rule", "rule/acme-0002@1"],
      ["provenance", "rule/acme-0002@1"],
    ] as const) {
      const result = await callTool(w.mcp, tool, { ref });
      expect(result.isError).toBe(true);
      expect(structured(result)).toEqual({ error: "not-found" });
    }
    const open = structured(await callTool(w.mcp, "open_proposals", { scope: "acme" }));
    expect(open).toEqual({ scope: "acme", total: 0, proposals: [], truncated: null });

    const apiJwt = await w.stack.sign(ANNA, AUD.api);
    for (const path of ["/v1/rules/acme-0002", "/v1/rules/acme-0002?version=1", "/v1/provenance/acme-0002", "/v1/provenance/acme-0002?version=1"]) {
      const response = await w.stack.app.request(path, { headers: { "cf-access-jwt-assertion": apiJwt } });
      expect(response.status, path).toBe(404);
      expect(await json(response)).toMatchObject({ error: "not-found" });
    }
  });

  // V3c: the only confirming MCP tool is rule_attest, which writes only after the person's own answer in the client
  // (elicitation, §17.6); a stateless client cannot give one.
  it("gives MCP no way to approve without the person: MCP JWT refused on the decision route, forged tool name fails, rule_attest without elicitation writes nothing", async () => {
    const w = await world();
    // Without a mandatory exception, so the missing elicitation refuses: `link: null` takes the stored recording link, whose
    // digits raise no doubt since r16 (D459); the caller's own `?t=` link would raise `digit-run`.
    expect((await callTool(w.mcp, "propose_rule", proposal({ source: { kind: "jamie", id: MEETING, quote: QUOTE, timestamp_s: 1062, link: null } }))).isError).not.toBe(true);
    expect(structured(await callTool(w.mcp, "read_rule", { ref: "rule/acme-0001" }))).toMatchObject({ classification: { reasons: ["mode"] } });

    const attest = await callTool(w.mcp, "rule_attest", { ref: "rule/acme-0001@1", quote: QUOTE });
    expect(attest.isError).toBe(true);
    expect(attest.structuredContent).toEqual({ error: "human-confirmation-unavailable", approval_url: `${PUBLIC_URL}/approval/rules/acme-0001` });

    // With a mandatory exception the approval page is refused first, as check 6 of attest() does (S9), and nothing is written.
    // The digit run stands in the statement, so the hold does not rest on the link.
    const statement = "Black hooks always need the supplier's delivery time first, reference 1234 5678 9012 3456.";
    expect((await callTool(w.mcp, "propose_rule", proposal({ statement }))).isError).not.toBe(true);
    expect(structured(await callTool(w.mcp, "read_rule", { ref: "rule/acme-0002" }))).toMatchObject({ classification: { reasons: ["uncertain", "mode"] } });
    const held = await callTool(w.mcp, "rule_attest", { ref: "rule/acme-0002@1", quote: QUOTE });
    expect(held.isError).toBe(true);
    expect(held.structuredContent).toEqual({ error: "mandatory-exception", approval_url: `${PUBLIC_URL}/approval/rules/acme-0002` });
    expect(structured(await callTool(w.mcp, "read_rule", { ref: "rule/acme-0002" }))).toMatchObject({ versions: [{ version: 1, status: "proposed" }], decisions: [] });

    const { tools } = await w.mcp.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(TOOLS);

    const mcpJwt = await w.stack.sign(ANNA, AUD.mcp);
    const page = await detailPage(w.stack, w.approval, "acme-0001");
    const viaForm = await submit(w.stack, { "cf-access-jwt-assertion": mcpJwt }, page, "confirm");
    expect(viaForm.status).toBe(401);
    expect(await viaForm.text()).toContain("Sign in to continue");
    const csrf = new Map(decisionForm(page, "confirm").fields).get("csrf") ?? "";
    expect(csrf).not.toBe("");
    const viaJson = await w.stack.app.request("/v1/rules/acme-0001/decision", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": mcpJwt, "content-type": "application/json", origin: PUBLIC_URL, csrf },
      body: JSON.stringify({ decision: "confirm", version: 1 }),
    });
    expect(viaJson.status).toBe(401);
    expect(viaJson.headers.get("www-authenticate")).toContain(RESOURCE_METADATA);
    expect(await json(viaJson)).toEqual({ error: "unauthorized", remedy: UNAUTHORIZED_REMEDY });

    const forged = await w.stack.app.request("/mcp", {
      method: "POST",
      headers: {
        "cf-access-jwt-assertion": mcpJwt,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "confirm_rule", arguments: { ref: "rule/acme-0001@1" } } }),
    });
    expect(forged.status).toBe(200);
    expect(await json(forged)).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: { isError: true, content: [{ type: "text", text: "MCP error -32602: Tool confirm_rule not found" }] },
    });

    const rule = structured(await callTool(w.mcp, "read_rule", { ref: "rule/acme-0001" }));
    expect(rule).toMatchObject({ bundle: { head: { ref: "rule/acme-0001@1", status: "proposed" } }, decisions: [] });
  });

  it("answers /mcp without a token or with a foreign-key JWT with 401 and the resource_metadata challenge", async () => {
    const w = await world();
    const initialize = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } },
    };
    const forged = await w.stack.sign(ANNA, AUD.mcp, await otherKey());
    for (const headers of [{}, { "cf-access-jwt-assertion": forged }]) {
      const response = await w.stack.app.request("/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify(initialize),
      });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain(RESOURCE_METADATA);
      expect(await json(response)).toEqual({ error: "unauthorized", remedy: UNAUTHORIZED_REMEDY });
    }
    const metadata = await w.stack.app.request("/.well-known/oauth-protected-resource");
    expect(await json(metadata)).toMatchObject({ resource: `${PUBLIC_URL}/mcp`, authorization_servers: ["https://example.cloudflareaccess.com"] });
  });
});

describe("E2E black hooks (dev-token)", () => {
  it("runs the same flow with the dev MCP bearer and an approval session", async () => {
    const stack = await startStack("dev-token");
    stacks.push(stack);
    const identity = String(stack.env.GROUNDNOTE_DEV_IDENTITY);
    expect((await stack.ops("/ops/scopes", { name: "acme" })).status).toBe(201);
    expect((await stack.ops("/ops/grants", { kind: "person", email: identity, scopes: ["acme"], rights: ["read", "propose", "decide"] })).status).toBe(201);
    const feederToken = String((await json(await stack.ops("/ops/grants", { kind: "service", auth: "bearer", scopes: ["acme"], rights: ["propose"] }))).token);

    const stored = await stack.app.request("/v1/sources", {
      method: "POST",
      headers: { authorization: `Bearer ${feederToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        scope: "acme",
        source: { kind: "jamie", id: MEETING, title: MEETING_TITLE, occurred_at: "2026-03-12T09:00:00Z", sender: null, link: MEETING_LINK },
        segments: [{ start_s: 1062, speaker: "Anna", text: QUOTE }],
        attachments: [],
      }),
    });
    expect(stored.status).toBe(201);

    const mcp = await mcpClient(stack.app, { authorization: `Bearer ${String(stack.env.GROUNDNOTE_DEV_MCP_TOKEN)}` });
    clients.push(mcp);
    expect(structured(await callTool(mcp, "propose_rule", proposal()))).toMatchObject({ ref: "rule/acme-0001@1", status: "proposed" });

    const login = await stack.app.request("/approval/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL },
      body: new URLSearchParams({ token: String(stack.env.GROUNDNOTE_DEV_APPROVAL_TOKEN) }).toString(),
    });
    expect(login.status).toBe(303);
    const setCookie = login.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    const session = /^(__Host-gn_session=[^;]+)/.exec(setCookie)?.[1];
    expect(session).toBeDefined();
    const credentials = { cookie: String(session) };

    const page = await detailPage(stack, credentials, "acme-0001");
    expect(page).toContain(`<blockquote lang="">${QUOTE}</blockquote>`);
    const decided = await submit(stack, credentials, page, "confirm");
    expect(decided.status).toBe(303);

    const bundle = only((await search(mcp, { text: CUSTOMER_TEXT })).bundles);
    expect(bundle.head).toMatchObject({ ref: "rule/acme-0001@2", status: "confirmed", source: { id: MEETING, timestamp: "17:42" } });
  });
});
