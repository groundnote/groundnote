import { memoryVault } from "../../support/token-vault.js";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../../../src/config/file.js";
import { ANTHROPIC_MESSAGES_URL } from "../../../src/extraction/anthropic.js";
import { ExtractionListener } from "../../../src/extraction/listener.js";
import { jsonLogger } from "../../../src/log.js";
import { memoryRuntime } from "../../../src/memory/runtime.js";
import { validConfig } from "../../support/config.js";
import { closeStores, openStores, tempDir, type Stores } from "../../support/db.js";
import { MODEL, seedMeeting, SOURCE } from "../extraction/setup.js";

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

const KEY = "GROUNDNOTE_EXTRACTION_KEY";
const AT = new Date("2026-03-12T12:00:00.000Z");

function setup(runner: "internal" | "external") {
  const stores = openStores(tempDir("groundnote-internal-runner-"));
  opened.push(stores);
  stores.scopes.create("acme");
  const config = parseConfig({
    ...validConfig(),
    scopes: [{ name: "acme", providers_allowed: ["anthropic"] }],
    memory: { extraction: { enabled: true, runner, model: MODEL, api_key_env: KEY, price: { input_usd_per_mtok: 3, output_usd_per_mtok: 15 } } },
  });
  const calls: string[] = [];
  const fetch = (input: string | URL | Request): Promise<Response> => {
    calls.push(input instanceof Request ? input.url : input.toString());
    return Promise.resolve(new Response(JSON.stringify({ content: [{ type: "text", text: "kein json" }], usage: { input_tokens: 10, output_tokens: 2 } }), { status: 200 }));
  };
  const memory = memoryRuntime({ config, feederSecrets: new Map(), ops: stores.ops, scopes: stores.scopes, rerank: null, secret: (name) => (name === KEY ? "k".repeat(40) : undefined), fetch, now: () => AT, log: jsonLogger(() => undefined), tokenVault: memoryVault() });
  const db = stores.scopes.open("acme");
  seedMeeting(db);
  new ExtractionListener(memory.extractionSettings, () => AT).stored(db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
  const state = () => (db.prepare("SELECT state FROM extraction_job").get() as { state: string }).state;
  return { memory, calls, state };
}

describe("the internal extraction runner on the memory timer (D355)", () => {
  it("claims the due job and calls the API model with runner internal", async () => {
    const s = setup("internal");
    expect(s.state()).toBe("queued");
    await s.memory.tick();
    expect(s.calls).toContain(ANTHROPIC_MESSAGES_URL);
    expect(s.state()).not.toBe("queued");
  });

  it("leaves the job to the subscription runner outside with runner external", async () => {
    const s = setup("external");
    await s.memory.tick();
    expect(s.calls).toEqual([]);
    expect(s.state()).toBe("queued");
  });
});
