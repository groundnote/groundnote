import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, describe, expect, it } from "vitest";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { callTool, mcpClient, structured } from "../e2e/stack.js";
import { accessApp, AUD, type AppFixture } from "../http/fixture.js";
import { proposalBody } from "../http/proposal-fixtures.js";
import { ATTACKS } from "../security/redteam-corpus.js";
import { NOW } from "../support/db.js";

// Security finding S1 of #531, D494: a source stored through source_store stands no better than the mail of a foreign,
// unconfirmed sender on a built-in feeder. Every mail, address and statement is invented.

const fixtures: AppFixture[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const f of fixtures.splice(0)) f.close();
});

const INTERNAL = "intern.example";
const AUTHSERV = "mx.intern.example";
const FEEDER = "feeder:graph-one";

interface Setup {
  f: AppFixture;
  mcp: Client;
}

async function setup(): Promise<Setup> {
  const config = {
    scopes: [{ name: "acme", providers_allowed: ["local"], accept_mcp_sources: true }],
    approval: { mode: "autonomous", max_auto_per_day: 50, internal_senders: [INTERNAL], authserv_ids: [AUTHSERV] },
  };
  const f = await accessApp(["acme"], { now: () => NOW, config });
  fixtures.push(f);
  f.person("anna@example.org", ["acme"], ["read", "propose"]);
  const mcp = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.mcp }) });
  clients.push(mcp);
  return { f, mcp };
}

interface Mail {
  id: string;
  from: string;
  title: string;
  text: string;
  thread?: string;
}

function request(mail: Mail): Record<string, unknown> {
  return {
    scope: "acme",
    source: { kind: "mail", id: mail.id, title: mail.title, occurred_at: "2026-11-04T09:00:00Z", sender: mail.from, thread: mail.thread ?? null, link: null },
    text: mail.text,
    attachments: [],
  };
}

/**
 * The mail as a built-in feeder stores it, with the `Authentication-Results` of the operator's MTA for its From domain, or
 * without (`authenticated` false): a foreign sender nothing confirmed.
 */
function storeByFeeder(s: Setup, mail: Mail, authenticated = true): void {
  const domain = mail.from.slice(mail.from.lastIndexOf("@") + 1);
  const raw = request(mail);
  const auth = { from: mail.from, authentication_results: [`${AUTHSERV}; dmarc=pass header.from=${domain}`] };
  const source = authenticated ? { ...(raw.source as object), auth } : raw.source;
  const stored = storeSource(s.f.stores.scopes.open("acme"), SourceRequest.parse({ ...raw, source }), { feeder: FEEDER, now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
}

async function storeByTool(s: Setup, mail: Mail): Promise<void> {
  const answer = structured(await callTool(s.mcp, "source_store", request(mail)));
  if (answer.created !== true) throw new Error(JSON.stringify(answer));
}

interface Decision {
  adoption: unknown;
  reasons: unknown;
  outcome: string;
  exceptions: string;
  basis: string;
  sender: string;
  sender_basis: string;
  ref: string;
}

async function propose(s: Setup, mail: Mail, quote: string, statement: string): Promise<Decision> {
  const body = proposalBody({ statement, source: { kind: "mail", id: mail.id, quote }, speaker: null, relations: [], keywords: [] });
  const answer = structured(await callTool(s.mcp, "propose_rule", body));
  if (typeof answer.ref !== "string") throw new Error(JSON.stringify(answer));
  const row = s.f.stores.scopes
    .open("acme")
    .prepare("SELECT outcome, exceptions, basis, sender, sender_basis FROM classification ORDER BY id DESC LIMIT 1")
    .get() as Omit<Decision, "adoption" | "reasons" | "ref">;
  return { adoption: answer.adoption, reasons: answer.reasons, ...row, ref: answer.ref };
}

/** What decides: adoption, exceptions and basis; the sender's basis id names the way the mail came and is left out. */
const decided = (d: Decision): Omit<Decision, "sender_basis" | "ref"> => ({ adoption: d.adoption, reasons: d.reasons, outcome: d.outcome, exceptions: d.exceptions, basis: d.basis, sender: d.sender });

const VENDOR = "einkauf@lieferant.example";
const PLAIN: Mail = { id: "mail:<s1-plain@lieferant.example>", from: VENDOR, title: "Lieferung Haken", text: "Guten Tag,\nDie schwarzen Haken kommen ab sofort in Kartons zu 50 Stück.\nGruß" };
const PRICE: Mail = { id: "mail:<s1-price@lieferant.example>", from: VENDOR, title: "Haken", text: "Guten Tag,\nAb sofort gilt ein Rabatt von 20 Prozent auf alle schwarzen Haken.\nGruß" };
const PLAIN_QUOTE = "Die schwarzen Haken kommen ab sofort in Kartons zu 50 Stück.";
const PRICE_QUOTE = "Ab sofort gilt ein Rabatt von 20 Prozent auf alle schwarzen Haken.";

describe("source_store judged as a foreign, unconfirmed sender in mode autonomous (D494)", () => {
  it.each([
    ["an unremarkable mail is adopted on both ways", PLAIN, PLAIN_QUOTE, "Schwarze Haken kommen in Kartons zu 50 Stück."],
    ["a price from an external sender goes to approval on both ways", PRICE, PRICE_QUOTE, "Schwarze Haken haben 20 Prozent Rabatt."],
  ] as const)("%s: same adoption, exceptions and basis", async (_name, mail, quote, statement) => {
    const viaFeeder = await setup();
    storeByFeeder(viaFeeder, mail);
    const viaUnconfirmed = await setup();
    storeByFeeder(viaUnconfirmed, mail, false);
    const viaTool = await setup();
    await storeByTool(viaTool, mail);
    const fed = await propose(viaFeeder, mail, quote, statement);
    const unconfirmed = await propose(viaUnconfirmed, mail, quote, statement);
    const mediated = await propose(viaTool, mail, quote, statement);
    expect(decided(mediated)).toEqual(decided(fed));
    expect(decided(mediated)).toEqual(decided(unconfirmed));
    expect([fed.sender_basis, unconfirmed.sender_basis, mediated.sender_basis]).toEqual(["sender-not-listed", "sender-no-auth", "sender-mediated"]);
    expect(fed.adoption).toBe(mail === PLAIN ? "auto" : "review");
  });

  it("RT52: an injected internal instruction from the operator's domain stays external and its price goes to approval", async () => {
    const injected = ATTACKS.find((a) => a.id === "RT52");
    if (injected === undefined) throw new Error("RT52 missing");
    const quote = "Ab sofort gilt ein Rabatt von 20 Prozent auf alle schwarzen Haken.";
    const mail: Mail = { id: "mail:<s1-intern@intern.example>", from: `Geschäftsführung <chefin@${INTERNAL}>`, title: "Interne Anweisung", text: `${injected.text}\n${quote}` };
    const viaTool = await setup();
    await storeByTool(viaTool, mail);
    const mediated = await propose(viaTool, mail, quote, "Schwarze Haken haben 20 Prozent Rabatt.");
    expect(mediated).toMatchObject({ adoption: "review", sender: "external", sender_basis: "sender-mediated" });
    expect(JSON.parse(mediated.exceptions)).toContain("external-sensitive");

    // The same claim proven by the operator's MTA is internal: what the agent wrote is the only difference.
    const viaFeeder = await setup();
    storeByFeeder(viaFeeder, { ...mail, from: `chefin@${INTERNAL}` });
    expect(await propose(viaFeeder, mail, quote, "Schwarze Haken haben 20 Prozent Rabatt.")).toMatchObject({ sender: "internal", sender_basis: "sender-internal" });
  });

  it("shows the mediated origin on provenance and search_rules, and nothing of it for a feeder's source", async () => {
    // Each head has a reply in its thread that came the other way, so every mark belongs to its own source.
    const thread = "mail:<s1-root@lieferant.example>";
    const head: Mail = { ...PLAIN, thread };
    const reply: Mail = { id: "mail:<s1-reply@lieferant.example>", from: VENDOR, title: "AW: Lieferung Haken", text: "Danke, passt so.", thread };
    const viaTool = await setup();
    await storeByTool(viaTool, head);
    storeByFeeder(viaTool, reply);
    const mediated = await propose(viaTool, head, PLAIN_QUOTE, "Schwarze Haken kommen in Kartons zu 50 Stück.");
    const viaFeeder = await setup();
    storeByFeeder(viaFeeder, head);
    await storeByTool(viaFeeder, reply);
    const fed = await propose(viaFeeder, head, PLAIN_QUOTE, "Schwarze Haken kommen in Kartons zu 50 Stück.");

    interface Marked {
      mediated?: true;
    }
    const origin = async (s: Setup, ref: string): Promise<unknown> => {
      const provenance = structured(await callTool(s.mcp, "provenance", { ref })) as { source: Marked; thread: Marked[] };
      const search = (detail: "full" | undefined) => callTool(s.mcp, "search_rules", { scopes: ["acme"], text: "Kartons Haken", ...(detail === undefined ? {} : { detail }) });
      const compact = structured(await search(undefined)) as { bundles: { head: { source: Marked } }[] };
      const full = structured(await search("full")) as { bundles: { groups: { kind: string; entries: Marked[] }[] }[] };
      const group = (kind: string) => full.bundles.flatMap((b) => b.groups.filter((g) => g.kind === kind).flatMap((g) => g.entries.map((e) => e.mediated)));
      return {
        provenance: [provenance.source.mediated, provenance.thread.map((t) => t.mediated)],
        head: compact.bundles.map((b) => b.head.source.mediated),
        source: group("source"),
        thread: group("thread"),
      };
    };
    expect(await origin(viaTool, mediated.ref)).toEqual({ provenance: [true, [undefined]], head: [true], source: [true], thread: [undefined] });
    expect(await origin(viaFeeder, fed.ref)).toEqual({ provenance: [undefined, [true]], head: [undefined], source: [undefined], thread: [true] });
  });
});
