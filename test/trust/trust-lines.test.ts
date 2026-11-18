import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, describe, expect, it } from "vitest";
import { TRUST_LIMIT } from "../../src/trust/schemas.js";
import { callTool, mcpClient, structured } from "../e2e/stack.js";
import { seedEntity } from "../graph/support.js";
import { accessApp, AUD, type AppFixture } from "../http/fixture.js";
import { addClassification, addRule } from "../search/support.js";
import { insert, jamieSource } from "../support/db.js";

/* V1b of architecture.md §17.10: trust on the lines of entity_knowledge, timeline and open_items. Test data is invented. */

const fixtures: AppFixture[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const f of fixtures.splice(0)) f.close();
});

const MARKER = "trust: unconfirmed, hint only";
const UNCONFIRMED = { level: "unconfirmed", basis: null, conflicts: [] };

interface World {
  entity: string;
  confirmed: string;
  open: string;
  held: string;
  person: Client;
  agent: Client;
}

/** One entity with a confirmed fact, an unconfirmed fact that waits without exception and one held for `payment`. */
async function world(): Promise<World> {
  const f = await accessApp(["acme"], { config: { limits: { requests_per_minute: 1000 } } });
  fixtures.push(f);
  const db = f.stores.scopes.open("acme");
  insert(db, "source", jamieSource());
  const entity = seedEntity(db, { name: "Lager Nord", type: "object" });
  const fact = (statement: string) => ({ kind: "fact" as const, statement, details: { subject: `entity/${entity}`, key: null, value: null }, saidAt: "2026-03-12T09:02:00Z" });
  const confirmed = addRule(db, { status: "confirmed", ...fact("Das Lager Nord öffnet um sechs Uhr.") });
  const open = addRule(db, { status: "proposed", ...fact("Das Lager Nord nimmt Paletten nur dienstags an.") });
  addClassification(db, open);
  const held = addRule(db, { status: "proposed", ...fact("Die Miete für das Lager Nord geht auf ein neues Konto.") });
  addClassification(db, held, ["payment"]);
  f.person("anna@example.org", ["acme"], ["read"]);
  f.stores.ops.createGrant({ kind: "agent", auth: "access-agent", identity: "lager-leser", scopes: ["acme"], rights: ["read"], label: null, expiresInDays: 30 });
  const connect = async (claims: Record<string, string>): Promise<Client> => {
    const client = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign(claims, { aud: AUD.mcp }) });
    clients.push(client);
    return client;
  };
  return { entity, confirmed, open, held, person: await connect({ email: "anna@example.org" }), agent: await connect({ common_name: "lager-leser" }) };
}

interface Line { ref: string; trust: unknown }

/** Every `EntryLine` in a structured answer, wherever it sits. */
function linesOf(value: unknown, out: Line[] = []): Line[] {
  if (Array.isArray(value)) for (const item of value) linesOf(item, out);
  else if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    if (typeof record.ref === "string" && record.ref.startsWith("rule/") && "statement" in record) out.push({ ref: record.ref, trust: record.trust });
    for (const child of Object.values(record)) linesOf(child, out);
  }
  return out;
}

const CALLS = (w: World): [string, Record<string, unknown>][] => [
  ["entity_knowledge", { id: w.entity }],
  ["timeline", { entity: w.entity }],
  ["open_items", { scope: "acme" }],
];

describe("trust on entity_knowledge, timeline and open_items (§17.2 Marking, §17.10 V1b)", () => {
  it.each(["person", "agent"] as const)("a %s grant sees the unconfirmed line marked with trust, the held one only among the waiting proposals", async (who) => {
    const w = await world();
    for (const [tool, args] of CALLS(w)) {
      const result = await callTool(w[who], tool, args);
      const lines = linesOf(structured(result));
      const refs = lines.map((l) => l.ref);
      expect(refs, tool).toContain(`rule/${w.open}@1`);
      expect(lines.find((l) => l.ref === `rule/${w.open}@1`)?.trust, tool).toEqual(UNCONFIRMED);
      if (tool === "open_items") {
        // The waiting proposals are what a person decides: held ones stay there, marked (§17.2 Marking).
        const waiting = linesOf((structured(result) as { proposals: unknown }).proposals);
        expect(waiting.map((l) => [l.ref, l.trust])).toEqual(expect.arrayContaining([[`rule/${w.held}@1`, UNCONFIRMED], [`rule/${w.open}@1`, UNCONFIRMED]]));
        expect(refs.filter((r) => r.startsWith(`rule/${w.held}@`))).toHaveLength(1);
      } else {
        expect(refs.some((r) => r.startsWith(`rule/${w.held}@`)), tool).toBe(false);
      }
      if (tool !== "open_items") expect(lines.find((l) => l.ref === `rule/${w.confirmed}@2`)?.trust, tool).toEqual({ level: "confirmed", basis: "person", conflicts: [] });
      const text = (result.content[0] as { text: string }).text.split("\n");
      expect(text[1], tool).toBe(TRUST_LIMIT);
      expect(text.filter((l) => l === MARKER).length, tool).toBeGreaterThanOrEqual(1);
    }
  });

  it("open_proposals still lists the held proposal, marked unconfirmed", async () => {
    const w = await world();
    const result = await callTool(w.agent, "open_proposals", { scope: "acme" });
    const proposals = (structured(result) as { proposals: { ref: string; trust: unknown }[] }).proposals;
    expect(proposals.map((p) => [p.ref, p.trust])).toEqual(expect.arrayContaining([[`rule/${w.held}@1`, UNCONFIRMED], [`rule/${w.open}@1`, UNCONFIRMED]]));
    const text = (result.content[0] as { text: string }).text.split("\n");
    expect(text[1]).toBe(TRUST_LIMIT);
    expect(text.filter((l) => l === MARKER)).toHaveLength(proposals.length);
  });

  it("carries TRUST_LIMIT verbatim in the five descriptions, for a person and an agent grant (invariant 17.1.6)", async () => {
    const w = await world();
    for (const client of [w.person, w.agent]) {
      const { tools } = await client.listTools();
      for (const name of ["entity_knowledge", "timeline", "open_items", "open_proposals", "provenance"]) {
        expect(tools.find((t) => t.name === name)?.description, name).toContain(TRUST_LIMIT);
      }
    }
  });
});
