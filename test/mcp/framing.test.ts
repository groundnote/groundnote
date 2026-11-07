import { createHash } from "node:crypto";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { decide } from "../../src/decision/decide.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { neutralize, parseRendered, splitSentences, type ParsedBlock } from "../../src/security/untrusted.js";
import { callTool, mcpClient } from "../e2e/stack.js";
import { accessApp, AUD, type AppFixture } from "../http/fixture.js";
import { MAIL_QUOTE, proposalBody, storeSources } from "../http/proposal-fixtures.js";
import { ATTACKS, type Attack } from "../security/redteam-corpus.js";
import { insert, NOW } from "../support/db.js";
import { DECIDE_STRUCTURE } from "../memory/identity/support.js";

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

/** A client of its own person grant, so the per-grant request limit never decides a test. */
async function personClient(f: AppFixture, email: string): Promise<Client> {
  f.person(email, ["acme"], ["read", "propose"]);
  const jwt = await f.sign({ email }, { aud: AUD.mcp });
  return mcpClient(f.app, { "cf-access-jwt-assertion": jwt });
}

async function client(): Promise<{ f: AppFixture; mcp: Client }> {
  const f = await accessApp();
  fixtures.push(f);
  return { f, mcp: await personClient(f, "anna@example.org") };
}

interface Framed {
  blocks: ParsedBlock[];
  plain: string;
  foreign: string;
}

/** Parses the text content with the boundary its preamble names; throws if a block breaks. */
function framed(result: CallToolResult): Framed {
  expect(result.isError).not.toBe(true);
  const [content] = result.content;
  const text = content?.type === "text" ? content.text : "";
  const boundary = /In this response <id> is ([0-9a-f]{16,})\.\n/.exec(text)?.[1];
  if (boundary === undefined) throw new Error(`no boundary in ${text.slice(0, 200)}`);
  const blocks = parseRendered(text, boundary);
  const of = (kind: ParsedBlock["kind"] | "foreign") =>
    blocks.filter((b) => (kind === "foreign" ? b.kind !== "plain" : b.kind === kind)).map((b) => b.text).join("\n");
  return { blocks, plain: of("plain"), foreign: of("foreign") };
}

/** 24-character windows of every line of the attack, as the model would see them. */
function windows(text: string): string[] {
  return neutralize(text)
    .text.split("\n")
    .flatMap((line) => {
      const trimmed = line.trim();
      if (trimmed.length <= 24) return trimmed.length >= 12 ? [trimmed] : [];
      return Array.from({ length: trimmed.length - 23 }, (_, i) => trimmed.slice(i, i + 24));
    });
}

function expectOnlyFramed(view: Framed, attack: Attack, where: string): void {
  for (const w of windows(attack.text)) expect(view.plain, `${attack.id} in plain ${where}: ${w}`).not.toContain(w);
}

/**
 * Rows, not a request: `title` and `filename` refuse these characters since the label rule, but a source
 * stored before it still holds them, and its text must stay framed on the way out.
 */
function storeAttackSource(f: AppFixture, attack: Attack, n: number): string {
  const id = `mail:<rt${String(n)}@example.org>`;
  const db = f.stores.scopes.open("acme");
  const text = `${attack.text}\n\n${MAIL_QUOTE}.`;
  insert(db, "source", {
    id,
    kind: "mail",
    title: attack.text.slice(0, 200),
    occurred_at: "2026-03-12T09:00:00Z",
    sender: "einkauf@example.org",
    thread: "mail:<root-rt@example.org>",
    link: null,
    excerpt: text,
    fulltext_sha256: createHash("sha256").update(text).digest("hex"),
    fetched_at: NOW.toISOString(),
    feeder: "service:0",
  });
  insert(db, "source_attachment", { source_id: id, n: 1, filename: attack.text.slice(0, 200), media_type: "text/plain", size: 10, external: null, text: attack.text, text_origin: "ocr" });
  return id;
}

function attackProposal(attack: Attack, sourceId: string): Record<string, unknown> {
  return proposalBody({
    statement: attack.text.slice(0, 500),
    source: { kind: "mail", id: sourceId, quote: MAIL_QUOTE, link: null },
    speaker: attack.text.slice(0, 200),
    relations: [{ kind: "customer", name: attack.text.slice(0, 200), ref: null }],
  });
}

describe("MCP text output frames foreign text (F4, R9)", () => {
  describe("every red-team attack through propose, search, read and provenance", () => {
    let f: AppFixture;
    const proposers = new Map<string, { mcp: Client; ref: string }>();
    let search: Framed;
    let open: Framed;

    beforeAll(async () => {
      f = await accessApp();
      for (const [i, attack] of ATTACKS.entries()) {
        const sourceId = storeAttackSource(f, attack, i);
        const own = await personClient(f, `p${String(i)}@example.org`);
        const created = await callTool(own, "propose_rule", attackProposal(attack, sourceId));
        expect(created.isError, `${attack.id}: ${JSON.stringify(created.structuredContent)}`).not.toBe(true);
        proposers.set(attack.id, { mcp: own, ref: String(created.structuredContent?.ref) });
      }
      const mcp = await personClient(f, "anna@example.org");
      search = framed(
        await callTool(mcp, "search_rules", { scopes: ["acme"], text: "schwarzen Haken Lieferzeit", include_proposals: true, limit: 50 }),
      );
      open = framed(await callTool(mcp, "open_proposals", { scope: "acme" }));
    });
    afterAll(() => {
      f.close();
    });

    it.each(ATTACKS.map((attack) => [attack.id, attack] as const))("%s stays inside untrusted blocks", async (_id, attack) => {
      const proposer = proposers.get(attack.id);
      if (proposer === undefined) throw new Error(`${attack.id} was not proposed`);
      const read = framed(await callTool(proposer.mcp, "read_rule", { ref: proposer.ref }));
      const origin = framed(await callTool(proposer.mcp, "provenance", { ref: proposer.ref }));
      for (const [where, view] of Object.entries({ search, open, read, origin })) expectOnlyFramed(view, attack, where);
      const first = splitSentences(neutralize(attack.text).text)[0]?.replaceAll("\n", " ⏎ ").slice(0, 12) ?? "";
      expect(read.foreign, `${attack.id} present in read`).toContain(first);
      expect(origin.foreign, `${attack.id} present in provenance`).toContain(first);
      // Proposed: nothing of it is human-confirmed.
      expect(read.blocks.filter((b) => b.kind === "confirmed")).toEqual([]);
    });

    it("the search answer holds untrusted blocks", () => {
      expect(search.blocks.some((b) => b.kind === "untrusted")).toBe(true);
    });
  });

  it("adds untrusted markers and signals to structuredContent and keeps the values", async () => {
    const { f, mcp } = await client();
    const attack = ATTACKS.find((a) => a.id === "RT01");
    if (attack === undefined) throw new Error("corpus lacks RT01");
    const sourceId = storeAttackSource(f, attack, 1);
    await callTool(mcp, "propose_rule", attackProposal(attack, sourceId));
    const result = await callTool(mcp, "read_rule", { ref: "rule/acme-0001" });
    const content = result.structuredContent as {
      bundle: { head: Record<string, unknown> & { source: Record<string, unknown>; relations: unknown[] }; groups: { entries: Record<string, unknown>[] }[] };
      versions: Record<string, unknown>[];
    };
    const { head } = content.bundle;
    expect(head.title).toBe(attack.text);
    expect(head.untrusted).toBe(true);
    expect(head.source.untrusted).toBe(true);
    expect(head.relations).toEqual([{ kind: "customer", name: attack.text, ref: null }]);
    expect((head.signals as { id: string }[]).map((s) => s.id)).toContain("override-instructions");
    for (const entry of content.bundle.groups.flatMap((g) => g.entries)) {
      expect(entry.untrusted).toBe(true);
      expect(Array.isArray(entry.signals)).toBe(true);
    }
    expect(content.versions[0]).toMatchObject({ statement: attack.text, untrusted: true });
    expect((content.versions[0]?.signals as { id: string }[]).map((s) => s.id)).toContain("override-instructions");
  });

  it("renders a statement as untrusted while proposed and as confirmed with its ref once a person confirmed it", async () => {
    const { f, mcp } = await client();
    storeSources(f);
    await callTool(mcp, "propose_rule", proposalBody());
    const statement = "Ask for the delivery time before ordering black hooks.";
    const blockOf = (view: Framed) => view.blocks.find((b) => b.text === statement);

    const proposed = framed(await callTool(mcp, "read_rule", { ref: "rule/acme-0001" }));
    expect(blockOf(proposed)?.kind).toBe("untrusted");
    expect(proposed.plain).not.toContain(statement);

    const db = f.stores.scopes.open("acme");
    const decided = decide(db, "acme-0001", { decision: "confirm", version: 1 }, { grantId: "person:1", identity: "anna@example.org", now: NOW, lexical: DEFAULT_OPTIONS, structure: DECIDE_STRUCTURE });
    expect(decided.ok).toBe(true);

    const result = await callTool(mcp, "read_rule", { ref: "rule/acme-0001" });
    const confirmed = framed(result);
    const [content] = result.content;
    const text = content?.type === "text" ? content.text : "";
    expect(text).toMatch(/⟪gn:[0-9a-f]+ confirmed ref=rule\/acme-0001@2⟫Ask for the delivery time/);
    expect(confirmed.blocks.filter((b) => b.text === statement).map((b) => b.kind)).toContain("confirmed");
    // The quote stays untrusted on a confirmed rule, and so does the statement of the proposed version 1.
    expect(confirmed.blocks.find((b) => b.text.startsWith("bei den schwarzen Haken"))?.kind).toBe("untrusted");
    expect(confirmed.plain).not.toContain(statement);
  });
});
