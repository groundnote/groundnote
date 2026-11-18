import { afterEach, describe, expect, it } from "vitest";
import { AGENT_OPERATIONS, type Caller } from "../../src/auth/scope-check.js";
import { parseConfig } from "../../src/config/file.js";
import type { Grant } from "../../src/db/ops-store.js";
import { encryptToRecipients } from "../../src/keys/age.js";
import { RateLimiter } from "../../src/http/rate-limit.js";
import { jsonLogger } from "../../src/log.js";
import type { ToolContext } from "../../src/mcp/context.js";
import { TOOL_OPERATION } from "../../src/mcp/server.js";
import { NO_STAGES } from "../../src/search/search.js";
import { mcpWith, type McpHarness } from "../helpers/mcp-with.js";
import { testMemory } from "../http/fixture.js";
import { validConfig } from "../support/config.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";
import { CallerStore } from "../../src/sealed/caller-store.js";
import { WaitPlaces } from "../../src/sealed/release-requests.js";

const stores: Stores[] = [];
const harnesses: McpHarness[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.close();
  for (const s of stores.splice(0)) closeStores(s);
});

/** The MCP server of a caller whose grant has `kind`, without the channel check in front of it. */
async function servedTools(grant: Grant): Promise<string[]> {
  const s = openStores(tempDir());
  stores.push(s);
  const config = parseConfig(validConfig());
  const log = jsonLogger(() => undefined, () => NOW);
  const memory = testMemory({ config, ops: s.ops, scopes: s.scopes, feederSecrets: new Map(), env: {}, now: () => NOW, log });
  const caller: Caller = { channel: "mcp", grant, credential: { auth: grant.auth, identity: grant.identity } };
  const ctx: ToolContext = { config, scopes: s.scopes, log, now: () => NOW, version: "0", stages: NO_STAGES, quoteRefusals: new RateLimiter(60, () => NOW), caller, memory, sealEncrypt: encryptToRecipients, sshKeygen: null , callerStore: new CallerStore(30_000), releaseWaits: new WaitPlaces(), agentApplicationEmails: new Set(), ops: s.ops };
  const h = await mcpWith(ctx);
  harnesses.push(h);
  return (await h.client.listTools()).tools.map((tool) => tool.name).sort();
}

const grantOf = (fields: Pick<Grant, "kind" | "auth" | "identity">): Grant => ({
  id: `${fields.kind}:1`,
  ...fields,
  scopes: ["acme"],
  rights: ["read"],
  label: null,
  active: true,
  createdAt: NOW.toISOString(),
  disabledAt: null,
  expiresAt: null,
});

const agentTools = Object.entries(TOOL_OPERATION).filter(([, operation]) => AGENT_OPERATIONS.has(operation)).map(([tool]) => tool).sort();

describe("the tools a grant kind is served on mcp (§5.4)", () => {
  it("serves a person every tool", async () => {
    expect(await servedTools(grantOf({ kind: "person", auth: "email", identity: "anna@example.org" }))).toEqual(Object.keys(TOOL_OPERATION).sort());
  });

  it("serves any other kind only the agent tools, so a kind that reaches mcp later starts narrow", async () => {
    expect(await servedTools(grantOf({ kind: "service", auth: "access-service", identity: "runner.access" }))).toEqual(agentTools);
  });
});
