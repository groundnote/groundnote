import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { chromium, type Browser, type Page } from "playwright";
import { afterEach, describe, expect, it } from "vitest";
import { listen } from "../../src/http/listen.js";
import { callTool, json, mcpClient, startStack, structured, type Stack } from "./stack.js";

/** docs/structure-adoption.md §5, §7, §9 through the real MCP surface and the real approval forms. */

const CHROMIUM = chromium.executablePath();
const HAS_CHROMIUM = existsSync(CHROMIUM) || process.env.CI === "true";
const SKIP_NOTE = HAS_CHROMIUM ? "" : ` (skipped: no Chromium at ${CHROMIUM}; run \`pnpm exec playwright install chromium\`)`;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => {
        if (address === null || typeof address === "string") reject(new Error("no port"));
        else resolve(address.port);
      });
    });
  });
}

interface Served {
  stack: Stack;
  url: string;
  tool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  feed(id: string, at: string): Promise<void>;
  page(): Promise<Page>;
}

async function served(approval: Record<string, unknown>): Promise<Served> {
  const port = await freePort();
  const url = `http://127.0.0.1:${String(port)}`;
  const stack = await startStack("dev-token", { config: { public_url: url, approval, limits: { requests_per_minute: 1000, decisions_per_minute: 100 } } });
  cleanups.push(() => stack.close());
  const listener = await listen(stack.app.fetch, "127.0.0.1", port);
  cleanups.push(() => listener.close());
  const identity = String(stack.env.GROUNDNOTE_DEV_IDENTITY);
  expect((await stack.ops("/ops/scopes", { name: "acme" })).status).toBe(201);
  expect((await stack.ops("/ops/grants", { kind: "person", email: identity, scopes: ["acme"], rights: ["read", "propose", "decide"] })).status).toBe(201);
  const feeder = await stack.ops("/ops/grants", { kind: "service", auth: "bearer", scopes: ["acme"], rights: ["propose"] });
  const feederToken = String((await json(feeder)).token);
  const mcp = await mcpClient(stack.app, { authorization: `Bearer ${String(stack.env.GROUNDNOTE_DEV_MCP_TOKEN)}` });
  cleanups.push(() => mcp.close());
  return {
    stack,
    url,
    tool: async (name, args) => structured(await callTool(mcp, name, args)),
    feed: async (id, at) => {
      const stored = await stack.app.request("/v1/sources", {
        method: "POST",
        headers: { authorization: `Bearer ${feederToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          scope: "acme",
          source: { kind: "jamie", id, title: `Termin ${id}`, occurred_at: at, sender: null, link: "https://jamie.example/x" },
          segments: [{ start_s: 0, speaker: "Anna", text: "Besprechung über den Vertrieb" }],
          attachments: [],
        }),
      });
      expect(stored.status).toBe(201);
    },
    page: async () => {
      const browser: Browser = await chromium.launch({ headless: true });
      cleanups.push(() => browser.close());
      const page = await (await browser.newContext()).newPage();
      await page.goto(`${url}/approval/login`);
      await page.getByLabel("Approval token").fill(String(stack.env.GROUNDNOTE_DEV_APPROVAL_TOKEN));
      await Promise.all([page.waitForURL(`${url}/approval`), page.getByRole("button", { name: "Sign in" }).click()]);
      return page;
    },
  };
}

const idOf = (answer: Record<string, unknown>): string => (answer.entity as { id: string }).id;

describe(`E2E structure adoption${SKIP_NOTE}`, () => {
  it.skipIf(!HAS_CHROMIUM)("mode C: confirms everything of a source in one step, one unticked item stays, through the real form", async () => {
    const s = await served({ mode: "manual" });
    await s.feed("jamie:weekly-1", "2026-03-12T09:00:00Z");
    const top = await s.tool("entity_create", { scope: "acme", type: "organisation", name: "Nordstern", parent_id: null, evidence: "source/jamie:weekly-1" });
    expect(top).toMatchObject({ adoption: "review", reasons: expect.arrayContaining(["mode", "scope-question"]) as string[] });
    const sales = await s.tool("entity_create", { scope: "acme", type: "department", name: "Vertrieb", parent_id: idOf(top), evidence: "source/jamie:weekly-1" });
    const buying = await s.tool("entity_create", { scope: "acme", type: "department", name: "Einkauf", parent_id: idOf(top), evidence: "source/jamie:weekly-1" });
    await s.tool("link_propose", { scope: "acme", from_ref: "source/jamie:weekly-1", to_ref: `entity/${idOf(sales)}`, type: "concerns", confidence: 0.9, reason: "the meeting is about it" });

    const page = await s.page();
    await page.goto(`${s.url}/approval/structure?scope=acme`);
    const form = page.locator("details.bulk form");
    expect(await form.getByRole("checkbox").count()).toBe(4);
    // A new top-level entity is a person's to tick, and what is below it follows only with it. The link is not
    // ticked either: its end Vertrieb is not confirmed yet (end-unconfirmed, D309), so nothing is preselected.
    expect(await form.getByRole("checkbox", { checked: true }).count()).toBe(0);
    for (const entity of [top, sales]) await form.locator(`input[value="${(entity.entity as { ref: string }).ref}"]`).check();
    const answered = page.waitForResponse((r) => r.request().method() === "POST" && r.url() === `${s.url}/v1/reviews/bulk`);
    await form.getByRole("button", { name: "Confirm selected" }).click();
    const response = await answered;
    await page.waitForLoadState();
    expect(response.status()).toBe(303);
    const shown = await page.content();
    expect(shown).not.toContain("csrf-failed");
    expect(shown).toContain("Confirmed 2 selected changes.");

    const left = await s.tool("entity_path", { id: idOf(buying) });
    expect(left.entity).toMatchObject({ status: "unconfirmed", pending: true });
    expect((await s.tool("entity_path", { id: idOf(sales) })).entity).toMatchObject({ status: "active", pending: false });
    // Einkauf and the link stay: the link was not ticked, its end stood only after this step.
    expect(await page.locator("details.bulk form").getByRole("checkbox").count()).toBe(2);

    // With the signed-in session of the browser: the right token from another origin, a wrong one from this origin.
    const target = (left.entity as { ref: string }).ref;
    const csrf = await page.locator('details.bulk form input[name="csrf"]').inputValue();
    for (const attempt of [
      { origin: "https://evil.example", token: csrf },
      { origin: s.url, token: "wrong" },
    ]) {
      const forged = await page.request.post(`${s.url}/v1/reviews/bulk`, {
        headers: { origin: attempt.origin },
        form: { target, csrf: attempt.token },
        maxRedirects: 0,
      });
      expect(forged.status()).toBe(403);
      expect(await forged.text()).toContain("csrf-failed");
    }
    expect((await s.tool("entity_path", { id: idOf(buying) })).entity).toMatchObject({ pending: true });
  });

  it.skipIf(!HAS_CHROMIUM)("mode A: adopts, marks and lists; a large move waits as a request a person applies in the browser", async () => {
    const s = await served({ mode: "autonomous", subtree_max_nodes: 2 });
    const top = await s.tool("entity_create", { scope: "acme", type: "organisation", name: "Nordstern", parent_id: null });
    expect(top).toMatchObject({ adoption: "review" });

    const page = await s.page();
    await page.goto(`${s.url}/approval/structure?scope=acme`);
    await page.getByRole("button", { name: "Confirm entity" }).first().click();
    await page.waitForLoadState();

    const sales = await s.tool("entity_create", { scope: "acme", type: "department", name: "Vertrieb", parent_id: idOf(top) });
    expect(sales).toMatchObject({ adoption: "auto", marking: expect.stringMatching(/^auto-adopted on \d{4}-\d{2}-\d{2}$/) as string });
    expect(sales.entity).toMatchObject({ pending: false, approval_url: null });
    const team = await s.tool("entity_create", { scope: "acme", type: "project", name: "Kampagne", parent_id: idOf(sales) });
    await s.tool("entity_create", { scope: "acme", type: "project", name: "Messe", parent_id: idOf(sales) });
    const target = await s.tool("entity_create", { scope: "acme", type: "department", name: "Holding Süd", parent_id: idOf(top) });
    expect(team.adoption).toBe("auto");

    const held = await s.tool("entity_move", { id: idOf(sales), parent_id: idOf(target), reason: "reorganisation" });
    expect(held).toMatchObject({ moved: false, approval_required: true, adoption: "review", reasons: ["large-subtree"], subtree_size: 3 });
    const request = held.request as { id: string; approval_url: string };
    expect((await s.tool("entity_path", { id: idOf(sales) })).path).toHaveLength(2);

    await page.goto(request.approval_url);
    expect(await page.content()).toContain("Nothing has moved yet.");
    const applied = page.waitForResponse((r) => r.request().method() === "POST" && r.url() === `${s.url}/v1/move-requests/${request.id}/decision`);
    await page.getByRole("button", { name: "Apply move" }).click();
    expect((await applied).status()).toBe(303);
    await page.waitForLoadState();
    expect(await page.content()).not.toContain("csrf-failed");
    expect((await s.tool("entity_path", { id: idOf(sales) })).path).toHaveLength(3);
    expect((await s.tool("entity_path", { id: idOf(team) })).path).toHaveLength(4);

    // An adopted entity is taken back from the list of what was adopted, as a new version.
    const leaf = await s.tool("entity_create", { scope: "acme", type: "project", name: "Sommerfest", parent_id: idOf(target) });
    expect(leaf.adoption).toBe("auto");
    await page.goto(`${s.url}/approval/auto?scope=acme`);
    const item = page.locator("section[aria-labelledby=structure] li").filter({ hasText: "Sommerfest" });
    await item.getByLabel("Why take it back?").fill("Das Fest gehört nicht hierher");
    const reverted = page.waitForResponse((r) => r.request().method() === "POST" && r.url() === `${s.url}/v1/reviews`);
    await item.getByRole("button", { name: "Take back" }).click();
    expect((await reverted).status()).toBe(303);
    await page.waitForLoadState();
    const after = await s.tool("entity_path", { id: idOf(leaf) });
    expect(after.entity).toMatchObject({ status: "archived", auto_adopted_at: null });
    expect((after.versions as { change: string; channel: string }[]).at(-1)).toMatchObject({ change: "revert", channel: "approval" });
  });
});
