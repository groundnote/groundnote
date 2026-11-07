import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { chromium, type Browser } from "playwright";
import { afterEach, describe, expect, it } from "vitest";
import { listen, type Listener } from "../../src/http/listen.js";
import { callTool, json, mcpClient, startStack, structured, type Stack } from "./stack.js";

const MEETING = "jamie:weekly-2026-03-12";
const QUOTE = "bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen";
const LINK = "https://jamie.example/weekly-2026-03-12";
const CHROMIUM = chromium.executablePath();
// CI installs Chromium, so a missing browser there must fail instead of skipping silently.
const HAS_CHROMIUM = existsSync(CHROMIUM) || process.env.CI === "true";
const SKIP_NOTE = HAS_CHROMIUM ? "" : ` (skipped: no Chromium at ${CHROMIUM}; run \`pnpm exec playwright install chromium\`)`;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A free TCP port on 127.0.0.1: the public_url has to name it before the stack starts. */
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
}

/** The dev-token stack behind a real TCP listener, so a browser sends its own Origin and Sec-Fetch headers. */
async function served(): Promise<Served> {
  const port = await freePort();
  const url = `http://127.0.0.1:${String(port)}`;
  const stack = await startStack("dev-token", { config: { public_url: url } });
  cleanups.push(() => stack.close());
  const listener: Listener = await listen(stack.app.fetch, "127.0.0.1", port);
  cleanups.push(() => listener.close());
  return { stack, url };
}

describe(`E2E approval channel in a real browser${SKIP_NOTE}`, () => {
  it.skipIf(!HAS_CHROMIUM)("signs in with the dev token and confirms a proposal through the real form, no csrf-failed", async () => {
    const { stack, url } = await served();
    const identity = String(stack.env.GROUNDNOTE_DEV_IDENTITY);
    expect((await stack.ops("/ops/scopes", { name: "acme" })).status).toBe(201);
    expect((await stack.ops("/ops/grants", { kind: "person", email: identity, scopes: ["acme"], rights: ["read", "propose", "decide"] })).status).toBe(201);
    const feeder = await stack.ops("/ops/grants", { kind: "service", auth: "bearer", scopes: ["acme"], rights: ["propose"] });
    const feederToken = String((await json(feeder)).token);
    const stored = await stack.app.request("/v1/sources", {
      method: "POST",
      headers: { authorization: `Bearer ${feederToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        scope: "acme",
        source: { kind: "jamie", id: MEETING, title: "Weekly Einkauf", occurred_at: "2026-03-12T09:00:00Z", sender: null, link: LINK },
        segments: [{ start_s: 1062, speaker: "Anna", text: QUOTE }],
        attachments: [],
      }),
    });
    expect(stored.status).toBe(201);

    const mcp = await mcpClient(stack.app, { authorization: `Bearer ${String(stack.env.GROUNDNOTE_DEV_MCP_TOKEN)}` });
    cleanups.push(() => mcp.close());
    const created = structured(
      await callTool(mcp, "propose_rule", {
        scope: "acme",
        kind: "rule",
        statement: "Before ordering black hooks, ask the supplier for the delivery time.",
        source: { kind: "jamie", id: MEETING, quote: QUOTE, timestamp_s: 1062, link: `${LINK}?t=1062` },
        said_at: "2026-03-12T09:14:00Z",
        speaker: "Anna",
        relations: [],
        keywords: ["Haken"],
        valid_from: "2026-03-12",
        supersedes: null,
      }),
    );
    expect(created).toMatchObject({ ref: "rule/acme-0001@1", status: "proposed", approval_url: `${url}/approval/rules/acme-0001` });

    const browser: Browser = await chromium.launch({ headless: true });
    cleanups.push(() => browser.close());
    const page = await (await browser.newContext()).newPage();

    await page.goto(`${url}/approval/login`);
    await page.getByLabel("Approval token").fill(String(stack.env.GROUNDNOTE_DEV_APPROVAL_TOKEN));
    await Promise.all([page.waitForURL(`${url}/approval`), page.getByRole("button", { name: "Sign in" }).click()]);

    await page.goto(String(created.approval_url));
    const decision = page.waitForRequest((r) => r.method() === "POST" && r.url() === `${url}/v1/rules/acme-0001/decision`);
    const answered = page.waitForResponse((r) => r.request().method() === "POST" && r.url() === `${url}/v1/rules/acme-0001/decision`);
    await page.getByRole("button", { name: "Confirm rule" }).click();
    const sent = await (await decision).allHeaders();
    const response = await answered;
    await page.waitForLoadState();

    const shown = await page.content();
    expect({ status: response.status(), csrfFailed: shown.includes("csrf-failed") }).toEqual({ status: 303, csrfFailed: false });
    expect({ origin: sent.origin, referer: sent.referer }).toEqual({ origin: url, referer: `${url}/approval/rules/acme-0001` });
    expect(new URL(page.url()).pathname).toBe("/approval/rules/acme-0001");

    const read = structured(await callTool(mcp, "read_rule", { ref: "rule/acme-0001" }));
    expect(read.versions).toMatchObject([{ version: 1, status: "proposed" }, { version: 2, status: "confirmed" }]);
    expect(read.decisions).toMatchObject([{ kind: "confirm", origin: "grant", version: 1, new_version: 2 }]);
  });
});
