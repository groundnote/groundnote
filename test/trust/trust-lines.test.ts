import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, describe, expect, it } from "vitest";
import { KindsConfig } from "../../src/config/memory/kinds.js";
import { KindsEntryReadPort } from "../../src/domain/kinds/read-port.js";
import { TRUST_LINE_HINT } from "../../src/mcp/tools/entity-knowledge.js";
import { EXCEPTION_WARNING, TRUST_LIMIT } from "../../src/trust/schemas.js";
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
const PAYMENT_MARKER = `${MARKER}; exceptions: payment — ${EXCEPTION_WARNING}`;
const UNCONFIRMED = { level: "unconfirmed", basis: null, conflicts: [] };
const PAYMENT = { ...UNCONFIRMED, exceptions: ["payment"] };
const HELD = { ...UNCONFIRMED, exceptions: ["payment", "injection"] };

interface World {
  f: AppFixture;
  entity: string;
  confirmed: string;
  open: string;
  marked: string;
  held: string;
  person: Client;
  agent: Client;
}

/**
 * One entity with a confirmed fact, an unconfirmed fact that waits without exception, one shown marked for `payment` and
 * one held for `injection` (it carries `payment` too, which never lets it through, E-008).
 */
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
  const marked = addRule(db, { status: "proposed", ...fact("Das Lager Nord rechnet Stellplätze ab März monatlich ab.") });
  addClassification(db, marked, ["payment"]);
  const held = addRule(db, { status: "proposed", ...fact("Die Miete für das Lager Nord geht auf ein neues Konto.") });
  addClassification(db, held, ["injection", "payment"]);
  f.person("anna@example.org", ["acme"], ["read"]);
  f.stores.ops.createGrant({ kind: "agent", auth: "access-agent", identity: "lager-leser", scopes: ["acme"], rights: ["read"], label: null, expiresInDays: 30 });
  const connect = async (claims: Record<string, string>): Promise<Client> => {
    const client = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign(claims, { aud: AUD.mcp }) });
    clients.push(client);
    return client;
  };
  return { f, entity, confirmed, open, marked, held, person: await connect({ email: "anna@example.org" }), agent: await connect({ common_name: "lager-leser" }) };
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
  it.each(["person", "agent"] as const)("a %s grant sees the unconfirmed and the payment line marked with trust, the injected one only among the waiting proposals", async (who) => {
    const w = await world();
    for (const [tool, args] of CALLS(w)) {
      const result = await callTool(w[who], tool, args);
      const lines = linesOf(structured(result));
      const refs = lines.map((l) => l.ref);
      expect(refs, tool).toContain(`rule/${w.open}@1`);
      expect(lines.find((l) => l.ref === `rule/${w.open}@1`)?.trust, tool).toEqual(UNCONFIRMED);
      expect(lines.find((l) => l.ref === `rule/${w.marked}@1`)?.trust, tool).toEqual(PAYMENT);
      if (tool === "open_items") {
        // The waiting proposals are what a person decides: held ones stay there, marked (§17.2 Marking).
        const waiting = linesOf((structured(result) as { proposals: unknown }).proposals);
        expect(waiting.map((l) => [l.ref, l.trust])).toEqual(expect.arrayContaining([[`rule/${w.held}@1`, HELD], [`rule/${w.open}@1`, UNCONFIRMED]]));
        expect(refs.filter((r) => r.startsWith(`rule/${w.held}@`))).toHaveLength(1);
      } else {
        expect(refs.some((r) => r.startsWith(`rule/${w.held}@`)), tool).toBe(false);
      }
      if (tool !== "open_items") expect(lines.find((l) => l.ref === `rule/${w.confirmed}@2`)?.trust, tool).toEqual({ level: "confirmed", basis: "person", conflicts: [] });
      const text = (result.content[0] as { text: string }).text.split("\n");
      expect(text[1], tool).toBe(TRUST_LIMIT);
      // one marker per unconfirmed line, right before that line's ref; a confirmed line has none
      const marked = text.flatMap((l, i) => (l.startsWith(MARKER) ? [text[i + 1]?.match(/\.ref: (rule\/\S+)$/)?.[1]] : []));
      const unconfirmed = lines.filter((l) => (l.trust as { level: string }).level !== "confirmed").map((l) => l.ref);
      expect(marked.sort(), tool).toEqual(unconfirmed.sort());
      expect(unconfirmed.length, tool).toBeGreaterThan(0);
      // the payment line's marker names its exception and the warning, wherever the line stands
      expect(text.filter((l, i) => l === PAYMENT_MARKER && text[i + 1]?.endsWith(`.ref: rule/${w.marked}@1`)).length, tool).toBeGreaterThan(0);
    }
  });

  it("marks a confirmed line no person confirmed as confirmed without a person, right before its ref (#404)", async () => {
    const w = await world();
    const db = w.f.stores.scopes.open("acme");
    const unattended = addRule(db, { status: "proposed", kind: "fact", statement: "Das Lager Nord hat zwölf Rampen.", details: { subject: `entity/${w.entity}`, key: null, value: null }, saidAt: "2026-03-12T09:03:00Z" });
    addClassification(db, unattended);
    const head = db.prepare("SELECT * FROM current_version WHERE rule_id = ?").get(unattended) as Record<string, unknown>;
    insert(db, "rule_version", { ...head, version: 2, status: "confirmed", reason: "confirmed", changed_at: "2026-10-01T08:00:00Z" });
    const marker = `trust: confirmed without a person (none) — ${EXCEPTION_WARNING}`;
    for (const [tool, args] of CALLS(w).filter(([name]) => name !== "open_items")) {
      const result = await callTool(w.person, tool, args);
      expect(linesOf(structured(result)).find((l) => l.ref === `rule/${unattended}@2`)?.trust, tool).toEqual({ level: "confirmed", basis: null, conflicts: [] });
      const text = (result.content[0] as { text: string }).text.split("\n");
      expect(text[1], tool).toBe(TRUST_LIMIT);
      expect(text.filter((l, i) => l === marker && text[i + 1]?.endsWith(`.ref: rule/${unattended}@2`)).length, tool).toBe(1);
      // the person-confirmed line keeps no marker
      expect(text.some((l, i) => l.startsWith("trust: ") && text[i + 1]?.endsWith(`.ref: rule/${w.confirmed}@2`)), tool).toBe(false);
    }
  });

  it("the approval pages of the entity list the held proposal, HTTP /v1 and MCP leave it out and show the payment one (§17.10 V1b)", async () => {
    const w = await world();
    const held = "Die Miete für das Lager Nord geht auf ein neues Konto.";
    const open = "Das Lager Nord nimmt Paletten nur dienstags an.";
    const marked = "Das Lager Nord rechnet Stellplätze ab März monatlich ab.";
    w.f.person("berta@example.org", ["acme"], ["read", "decide"]);
    const approval = { "cf-access-jwt-assertion": await w.f.sign({ email: "berta@example.org" }, { aud: AUD.approval }) };
    for (const path of [`/approval/knowledge/entities/${w.entity}`, `/approval/knowledge/entities/${w.entity}/timeline`]) {
      const response = await w.f.app.request(path, { headers: approval });
      expect(response.status, path).toBe(200);
      const html = await response.text();
      expect(html, path).toContain(held);
      expect(html, path).toContain(open);
    }
    const api = { "cf-access-jwt-assertion": await w.f.sign({ email: "anna@example.org" }, { aud: AUD.api }) };
    for (const path of [`/v1/entities/${w.entity}/knowledge`, `/v1/timeline?entity=${w.entity}`]) {
      const response = await w.f.app.request(path, { headers: api });
      expect(response.status, path).toBe(200);
      const json = await response.text();
      expect(json, path).toContain(open);
      expect(json, path).toContain(marked);
      expect(json, path).not.toContain(held);
    }
    for (const [tool, args] of CALLS(w).slice(0, 2)) {
      const json = JSON.stringify(structured(await callTool(w.person, tool, args)));
      expect(json, tool).toContain(open);
      expect(json, tool).toContain(marked);
      expect(json, tool).not.toContain(held);
    }
  });

  it("names a held opposing proposal only where held proposals are listed and counts it elsewhere (§17.2 Open conflict, S3)", async () => {
    const w = await world();
    const db = w.f.stores.scopes.open("acme");
    const contradicts = db.prepare(
      `INSERT INTO link (seq, id, from_ref, to_ref, type, origin, confidence, reason, valid_from, created_at, created_by, follows_proposal)
       VALUES (?, ?, ?, ?, 'contradicts', 'proposed', 0.4, 'the days differ', '2026-03-12T10:00:00Z', '2026-03-12T10:00:00Z', 'agent:1', 0)`,
    );
    contradicts.run(1, "acme-l0001", `rule/${w.open}`, `rule/${w.held}`);
    contradicts.run(2, "acme-l0002", `rule/${w.confirmed}`, `rule/${w.held}`);
    const open = `rule/${w.open}@1`;
    const confirmed = `rule/${w.confirmed}@2`;
    const counted = { level: "conflict", basis: null, conflicts: [], held_conflicts: 1 };
    const named = { level: "conflict", basis: null, conflicts: [`rule/${w.held}@1`] };
    const marker = "trust: conflict with 1 held for a person, hint only";

    // entity_knowledge and timeline show the default view: the held one is counted, the marker line says so
    for (const [tool, args] of CALLS(w).slice(0, 2)) {
      const result = await callTool(w.person, tool, args);
      const lines = linesOf(structured(result));
      expect(lines.find((l) => l.ref === open)?.trust, tool).toEqual(counted);
      expect(lines.find((l) => l.ref === confirmed)?.trust, tool).toEqual({ level: "confirmed", basis: "person", conflicts: [], held_conflicts: 1 });
      const text = (result.content[0] as { text: string }).text.split("\n");
      expect(text[text.indexOf(marker) + 1], tool).toMatch(new RegExp(`\\.ref: ${open}$`));
      expect(text.join("\n"), tool).not.toContain(`rule/${w.held}@1`);
    }
    // the waiting proposals of open_items and open_proposals list held ones, so they name them
    const items = structured(await callTool(w.person, "open_items", { scope: "acme" })) as { proposals: unknown };
    expect(linesOf(items.proposals).find((l) => l.ref === open)?.trust).toEqual(named);
    const listed = (structured(await callTool(w.agent, "open_proposals", { scope: "acme" })) as { proposals: Line[] }).proposals;
    expect(listed.find((p) => p.ref === open)?.trust).toEqual(named);

    // read_rule and GET /v1/rules/:id count
    const read = (await callTool(w.agent, "read_rule", { ref: `rule/${w.open}` })).content[0] as { text: string };
    expect(read.text.split("\n")).toContain(marker);
    expect(read.text).toContain("bundle.head.trust.held_conflicts: 1");
    expect(read.text).not.toContain(`rule/${w.held}@1`);
    const api = { "cf-access-jwt-assertion": await w.f.sign({ email: "anna@example.org" }, { aud: AUD.api }) };
    const rest = await w.f.app.request(`/v1/rules/${w.open}`, { headers: api });
    expect(rest.status).toBe(200);
    expect(((await rest.json()) as { bundle: { head: { trust: unknown } } }).bundle.head.trust).toEqual(counted);

    // the read port per view: default (page, timeline) and confirmed-only (commitments, questions) count, view all names
    const port = new KindsEntryReadPort({ open: () => db, now: () => new Date("2026-11-18T10:00:00Z"), kinds: KindsConfig.parse({}), recheckAfterDays: 180 });
    const trustIn = async (filter: { includeProposed: boolean; defaultView?: boolean }) =>
      new Map((await port.list({ scope: "acme", limit: 50, ...filter })).map((e) => [e.line.ref, e.line.trust]));
    expect((await trustIn({ includeProposed: true, defaultView: true })).get(open)).toEqual(counted);
    expect((await trustIn({ includeProposed: false })).get(confirmed)).toEqual({ level: "confirmed", basis: "person", conflicts: [], held_conflicts: 1 });
    const all = await trustIn({ includeProposed: true });
    expect(all.get(open)).toEqual(named);
    expect(all.get(confirmed)).toEqual({ level: "confirmed", basis: "person", conflicts: [`rule/${w.held}@1`] });
  });

  it("open_proposals still lists the held proposal, marked unconfirmed", async () => {
    const w = await world();
    const result = await callTool(w.agent, "open_proposals", { scope: "acme" });
    const proposals = (structured(result) as { proposals: { ref: string; trust: unknown }[] }).proposals;
    expect(proposals.map((p) => [p.ref, p.trust])).toEqual(
      expect.arrayContaining([[`rule/${w.held}@1`, HELD], [`rule/${w.marked}@1`, PAYMENT], [`rule/${w.open}@1`, UNCONFIRMED]]),
    );
    const text = (result.content[0] as { text: string }).text.split("\n");
    expect(text[1]).toBe(TRUST_LIMIT);
    expect(text.filter((l) => l.startsWith(MARKER))).toHaveLength(proposals.length);
    expect(text).toContain(`${MARKER}; exceptions: payment, injection — ${EXCEPTION_WARNING}`);
  });

  it("carries TRUST_LIMIT verbatim in the five descriptions, for a person and an agent grant (invariant 17.1.6)", async () => {
    const w = await world();
    for (const client of [w.person, w.agent]) {
      const { tools } = await client.listTools();
      for (const name of ["entity_knowledge", "timeline", "open_items", "open_proposals", "provenance"]) {
        expect(tools.find((t) => t.name === name)?.description, name).toContain(TRUST_LIMIT);
      }
      // the three tools whose lines carry no quote point to `provenance` for it (§17.2 Marking)
      for (const name of ["entity_knowledge", "timeline", "open_items"]) {
        expect(tools.find((t) => t.name === name)?.description, name).toContain(TRUST_LINE_HINT);
      }
    }
  });
});
