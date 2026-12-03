import { testMemory } from "../../http/fixture.js";
import { RateLimiter } from "../../../src/http/rate-limit.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { parseConfig } from "../../../src/config/file.js";
import { openConnection, type Db } from "../../../src/db/connection.js";
import { latestVersion, schemaVersion, type Migration } from "../../../src/db/migrate.js";
import { opsMigrations } from "../../../src/db/migrations/ops/index.js";
import { scopeMigrations } from "../../../src/db/migrations/scope/index.js";
import { encryptToRecipients } from "../../../src/keys/age.js";
import { jsonLogger } from "../../../src/log.js";
import type { ToolContext } from "../../../src/mcp/context.js";
import { NO_STAGES } from "../../../src/search/search.js";
import { mcpCaller, mcpWith, type McpHarness } from "../../helpers/mcp-with.js";
import { opsDbWith, scopeDbWith, upgradeOps, upgradeScope } from "../../helpers/migrate-with.js";
import { validConfig } from "../../support/config.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../../support/db.js";
import { CallerStore } from "../../../src/sealed/caller-store.js";
import { WaitPlaces } from "../../../src/sealed/release-requests.js";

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
  "source_known",
  "source_store",
  "timeline",
  "trust_weekly",
];

function example(version: number, table = "memory_example"): Migration {
  return { version, sql: `CREATE TABLE ${table} (id INTEGER PRIMARY KEY)` };
}

function tableExists(db: Db, table: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
}

const SCOPE_LATEST = latestVersion(scopeMigrations);
const OPS_LATEST = latestVersion(opsMigrations);

const dbs: Db[] = [];
function tracked(db: Db): Db {
  dbs.push(db);
  return db;
}
const stores: Stores[] = [];
const harnesses: McpHarness[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.close();
  for (const db of dbs.splice(0)) db.close();
  for (const s of stores.splice(0)) closeStores(s);
});

describe.each([
  ["scopeDbWith", scopeDbWith, SCOPE_LATEST],
  ["opsDbWith", opsDbWith, OPS_LATEST],
] as const)("%s", (_name, dbWith, latest) => {
  it("runs a package migration on top of everything registered", () => {
    const db = tracked(dbWith([example(latest + 1)]));
    expect(tableExists(db, "memory_example")).toBe(true);
    expect(schemaVersion(db)).toBe(latest + 1);
  });

  it("gives the registered schema without extras", () => {
    const db = tracked(dbWith([]));
    expect(schemaVersion(db)).toBe(latest);
    expect(tableExists(db, "memory_example")).toBe(false);
  });

  it.each([
    ["below the registered", latest - 1],
    ["equal to the registered", latest],
  ])("throws for a version %s", (_case, version) => {
    expect(() => dbWith([example(version)])).toThrow(RangeError);
  });

  it("throws for a version given twice", () => {
    expect(() => dbWith([example(latest + 1), example(latest + 1, "memory_other")])).toThrow(RangeError);
  });
});

describe("scopeDbWith", () => {
  it("names the scope in `meta`", () => {
    const db = tracked(scopeDbWith([], "beta"));
    expect(db.prepare("SELECT scope FROM meta WHERE singleton = 1").get()).toEqual({ scope: "beta" });
  });
});

describe.each([
  ["upgradeScope", upgradeScope, scopeDbWith, SCOPE_LATEST],
  ["upgradeOps", upgradeOps, opsDbWith, OPS_LATEST],
] as const)("%s", (_name, upgrade, dbWith, latest) => {
  it("runs a package migration on an open file", () => {
    const db = tracked(dbWith([]));
    upgrade(db, [example(latest + 1)]);
    expect(tableExists(db, "memory_example")).toBe(true);
    expect(schemaVersion(db)).toBe(latest + 1);
  });

  it("runs on top of an earlier upgrade", () => {
    const db = tracked(dbWith([example(latest + 1)]));
    upgrade(db, [example(latest + 2, "memory_second")]);
    expect(tableExists(db, "memory_second")).toBe(true);
    expect(schemaVersion(db)).toBe(latest + 2);
  });

  it("throws for a version below the registered and leaves the file alone", () => {
    const db = tracked(dbWith([]));
    expect(() => {
      upgrade(db, [example(latest - 1)]);
    }).toThrow(RangeError);
    expect(tableExists(db, "memory_example")).toBe(false);
    expect(schemaVersion(db)).toBe(latest);
  });

  it("refuses an empty file and writes nothing", () => {
    const db = tracked(openConnection(`${tempDir("groundnote-helpers-")}/empty.sqlite`, { mustExist: false }));
    expect(() => {
      upgrade(db, [example(latest + 1)]);
    }).toThrow("upgrade needs a migrated file");
    expect(schemaVersion(db)).toBe(0);
    expect(tableExists(db, "meta")).toBe(false);
  });
});

describe("upgradeScope on a store", () => {
  it("serves later `open` calls of the scope", () => {
    const s = openStores(tempDir());
    stores.push(s);
    s.scopes.create("acme");
    upgradeScope(s.scopes.open("acme"), [example(SCOPE_LATEST + 1)]);
    expect(tableExists(s.scopes.open("acme"), "memory_example")).toBe(true);
  });
});

function context(): ToolContext {
  const s = openStores(tempDir());
  stores.push(s);
  s.scopes.create("acme");
  const grant = s.ops.createGrant({ kind: "person", auth: "email", identity: "anna@example.org", scopes: ["acme"], rights: ["read", "propose"], label: null });
  const config = parseConfig(validConfig());
  const memory = testMemory({ config, ops: s.ops, scopes: s.scopes, feederSecrets: new Map(), env: {}, now: () => NOW, log: jsonLogger(() => undefined, () => NOW) });
  return {
    memory,
    config,
    scopes: s.scopes,
    log: jsonLogger(() => undefined, () => NOW),
    now: () => NOW,
    version: "0.0.0-test",
    stages: NO_STAGES,
    quoteRefusals: new RateLimiter(60, () => NOW),
    caller: mcpCaller(grant),
    sealEncrypt: encryptToRecipients,
    sshKeygen: null,
    callerStore: new CallerStore(30_000),
    releaseWaits: new WaitPlaces(),
    agentApplicationEmails: new Set(), ops: s.ops,
  };
}

function registerEcho(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "memory_echo",
    { description: "Echo for the helper test.", inputSchema: { text: z.string() } },
    ({ text }) => ({ content: [{ type: "text", text: `${ctx.caller.grant.identity}: ${text}` }] }),
  );
}

async function harness(ctx: ToolContext, registrars: Parameters<typeof mcpWith>[1]): Promise<McpHarness> {
  const h = await mcpWith(ctx, registrars);
  harnesses.push(h);
  return h;
}

describe("mcpWith", () => {
  it("lists the existing tools without registrars", async () => {
    const { client } = await harness(context(), []);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names.sort()).toEqual(TOOLS);
  });

  it("lists an additional tool beside the existing ones", async () => {
    const { client } = await harness(context(), [registerEcho]);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names.sort()).toEqual([...TOOLS, "memory_echo"].sort());
  });

  it("calls the additional tool with the caller of the context", async () => {
    const h = await harness(context(), [registerEcho]);
    const result = await h.call("memory_echo", { text: "hallo" });
    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "anna@example.org: hallo" }]);
  });

  it("still calls an existing tool", async () => {
    const h = await harness(context(), [registerEcho]);
    const result = await h.call("scopes");
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ scopes: [{ scope: "acme", locked: false }] });
  });
});

describe("mcpCaller", () => {
  it("is a person on the MCP channel", () => {
    const { caller } = context();
    expect(caller.channel).toBe("mcp");
    expect(caller.credential).toEqual({ auth: "email", identity: "anna@example.org" });
  });
});
