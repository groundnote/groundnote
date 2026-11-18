import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import type { Caller } from "../../src/auth/scope-check.js";
import { parseConfig } from "../../src/config/file.js";
import type { Grant } from "../../src/db/ops-store.js";
import { RateLimiter } from "../../src/http/rate-limit.js";
import { encryptToRecipients } from "../../src/keys/age.js";
import { jsonLogger } from "../../src/log.js";
import { MCP_ANSWER_MAX_CHARS } from "../../src/contracts/output.js";
import { registerSealedRead } from "../../src/mcp/tools/sealed-read.js";
import { SealedList } from "../../src/sealed/list.js";
import { SealedMeta } from "../../src/sealed/meta.js";
import { NO_STAGES } from "../../src/search/search.js";
import { callTool, mcpClient } from "../e2e/stack.js";
import { seedEntity } from "../graph/support.js";
import { mcpWith, type McpHarness } from "../helpers/mcp-with.js";
import { accessApp, AUD, testMemory, type AppFixture } from "../http/fixture.js";
import { validConfig } from "../support/config.js";
import { NOW } from "../support/db.js";
import { ageBlob, blob, entry, FINGERPRINT, sealedInsert, sealedVersion, seedSealed, sha256, SIGNATURE, subject } from "../support/sealed.js";
import { CallerStore } from "../../src/sealed/caller-store.js";
import { WaitPlaces } from "../../src/sealed/release-requests.js";

// The MCP read tools of the sealed store (architecture.md §16.15 5c). Names, values, grants and signatures are invented.

const ANNA = "anna@example.org";
const BERTA = "berta@example.org";
const NAME = "Erika Beispiel";
const LABEL = "Name acme-e0001";
const VALUE = "erfundener Wert";
const SEALED = { scopes: { acme: { tier: "standard" } }, kinds: { "tax-id": { form: "value" } } };
const TOOLS = ["sealed_list", "sealed_resolve"] as const;
const AT4 = /confirm|reject|revoke|review|decide|approve|archive|revert|redact|erase|purge|tombstone/;
/** The sentence on the days (4e-4), verbatim. */
const DAYS_SENTENCE =
  "The days valid_until and document_date are stated by the host and checked only by `groundnote sealed dates` on a machine with a pin.";

const open: AppFixture[] = [];
const clients: Client[] = [];
const harnesses: McpHarness[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const h of harnesses.splice(0)) await h.close();
  for (const f of open.splice(0)) f.close();
});

/**
 * Anna (`read`) and Berta (`sealed-write` and `sealed-release`, no `read`) on acme and beta, beta outside `sealed.scopes`;
 * the rows of `seedSealed`: s0001 a value of `NAME` with `LABEL` on its subject row, confirmed by a signer, and s0002 an
 * intake document with a document date, unconfirmed.
 */
async function app(sealed: unknown = SEALED): Promise<AppFixture> {
  const f = await accessApp(["acme", "beta"], { config: { instance: "inst-a", ...(sealed === null ? {} : { sealed }) } });
  open.push(f);
  f.person(ANNA, ["acme", "beta"], ["read"]);
  f.person(BERTA, ["acme", "beta"], ["sealed-write", "sealed-release"]);
  const db = f.stores.scopes.open("acme");
  seedEntity(db, { name: NAME, type: "person", status: "active" });
  seedSealed(db);
  const hash = sha256(ageBlob(VALUE));
  const at = "2026-11-10T10:00:00Z";
  const statement = { v: 1, instance: "inst-a", scope: "acme", sid: "s0001", n: 1, blob_sha256: hash, subject: { type: "entity", ref: "entity/acme-e0001" }, subject_label: LABEL, at };
  sealedInsert(db, "sealed_event", { entry_id: "acme-s0001", n: 1, blob_sha256: hash, kind: "confirm", at, by: FINGERPRINT, statement: JSON.stringify(statement), signature: SIGNATURE, reason_code: null });
  return f;
}

async function mcp(f: AppFixture, email = ANNA): Promise<Client> {
  const client = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email }, { aud: AUD.mcp }) });
  clients.push(client);
  return client;
}

async function route(f: AppFixture, path: string, email = ANNA): Promise<Response> {
  return f.app.request(path, { headers: { "cf-access-jwt-assertion": await f.sign({ email }, { aud: AUD.api }) } });
}

function structured(result: CallToolResult): Record<string, unknown> {
  return result.structuredContent ?? {};
}

function text(result: CallToolResult): string {
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** The code of an expected tool error, or the SDK's input error. */
function errorOf(result: CallToolResult): string {
  expect(result.isError).toBe(true);
  const code = structured(result).error;
  if (typeof code === "string") return code;
  return text(result).includes("Input validation error") ? "input" : `unexpected: ${JSON.stringify(result.content)}`;
}

/** The answer without the markers every MCP answer carries (`annotateForeign`, §9). */
function unmarked(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unmarked);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "untrusted" && key !== "signals").map(([key, inner]) => [key, unmarked(inner)]));
}

/** A ToolContext of the app's stores for an agent caller, so the scope check stands behind the tool on its own. */
function agentContext(f: AppFixture, grant: Grant): Parameters<typeof mcpWith>[0] {
  const config = parseConfig({ ...validConfig(), instance: "inst-a", sealed: SEALED });
  const log = jsonLogger((line) => f.logs.push(line), () => NOW);
  const caller: Caller = { channel: "mcp", grant, credential: { auth: grant.auth, identity: grant.identity } };
  const memory = testMemory({ config, ops: f.stores.ops, scopes: f.stores.scopes, feederSecrets: new Map(), env: {}, now: () => NOW, log });
  return { config, scopes: f.stores.scopes, log, now: () => NOW, version: "0", stages: NO_STAGES, quoteRefusals: new RateLimiter(60, () => NOW), caller, memory, sealEncrypt: encryptToRecipients, sshKeygen: "ssh-keygen" , callerStore: new CallerStore(30_000), releaseWaits: new WaitPlaces(), agentApplicationEmails: new Set(), ops: f.stores.ops };
}

describe("MCP sealed_list and sealed_resolve (§16.15 5c)", () => {
  it("serves both tools to a person, and no name matches AT4", async () => {
    const names = (await (await mcp(await app())).listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining([...TOOLS]));
    for (const name of TOOLS) expect(name).not.toMatch(AT4);
  });

  it("answers what the routes answer, through the same functions", async () => {
    const f = await app();
    const client = await mcp(f);
    const cases: [string, Record<string, unknown>, string][] = [
      ["sealed_list", { scope: "acme" }, "/v1/sealed?scope=acme"],
      ["sealed_list", { scope: "acme", subject: "crm:K-1001" }, "/v1/sealed?scope=acme&subject=crm%3AK-1001"],
      ["sealed_resolve", { ref: "groundnote:sealed/acme/s0001" }, "/v1/sealed/resolve?ref=groundnote%3Asealed%2Facme%2Fs0001"],
      ["sealed_resolve", { ref: "groundnote:sealed/acme/s0002@1" }, "/v1/sealed/resolve?ref=groundnote%3Asealed%2Facme%2Fs0002%401"],
    ];
    for (const [tool, input, path] of cases) {
      const result = await callTool(client, tool, input);
      expect(result.isError, path).not.toBe(true);
      const answer = unmarked(structured(result));
      expect(answer, path).toEqual(await (await route(f, path)).json());
      if (tool === "sealed_list") SealedList.parse(answer);
      else SealedMeta.parse(answer);
    }
  });

  it("answers the route's codes for an unknown sid or version and a ref without a confirmed version", async () => {
    const f = await app();
    const client = await mcp(f);
    for (const [ref, code] of [
      ["groundnote:sealed/acme/s0009", "sealed-unknown"],
      ["groundnote:sealed/acme/s0001@2", "version-unknown"],
      ["groundnote:sealed/acme/s0002", "sealed-pending"],
      ["groundnote:sealed/acme/s1", "ref-invalid"],
      ["sealed/acme/s0001", "ref-invalid"],
    ] as const) {
      expect(errorOf(await callTool(client, "sealed_resolve", { ref })), ref).toBe(code);
      const routed = await route(f, `/v1/sealed/resolve?ref=${encodeURIComponent(ref)}`);
      expect(await routed.json(), ref).toMatchObject({ error: code });
    }
  });

  it("takes the scope from the ref: one byte-equal scope-not-allowed for a known and an unknown sid, and no scope field", async () => {
    const f = await app();
    f.person("carla@example.org", ["beta"], ["read"]);
    const outside = await mcp(f, "carla@example.org");
    const known = await callTool(outside, "sealed_resolve", { ref: "groundnote:sealed/acme/s0001@1" });
    const unknown = await callTool(outside, "sealed_resolve", { ref: "groundnote:sealed/acme/s0009" });
    expect(errorOf(known)).toBe("scope-not-allowed");
    expect(JSON.stringify(known)).toBe(JSON.stringify(unknown));
    expect(errorOf(await callTool(await mcp(f), "sealed_resolve", { ref: "groundnote:sealed/acme/s0001", scope: "acme" }))).toBe("input");
  });

  it("checks in the order of every MCP tool: the input before the right (a deviation from the routes), then sealed-off, the scope, sealed-scope-off", async () => {
    const off = await app(null);
    const offReader = await mcp(off);
    expect(errorOf(await callTool(offReader, "sealed_list", { scope: "Acme" }))).toBe("input");
    expect(errorOf(await callTool(offReader, "sealed_list", { scope: "gamma" }))).toBe("sealed-off");
    expect(errorOf(await callTool(offReader, "sealed_resolve", { ref: "kaputt" }))).toBe("ref-invalid");
    expect(errorOf(await callTool(offReader, "sealed_resolve", { ref: "groundnote:sealed/gamma/s0001" }))).toBe("sealed-off");

    const f = await app();
    // Without `read`: a malformed input gets the input's error, a well-formed one the right's; the routes answer 403 to both.
    const writer = await mcp(f, BERTA);
    expect(errorOf(await callTool(writer, "sealed_list", { scope: "acme", after: "7" }))).toBe("input");
    expect(errorOf(await callTool(writer, "sealed_resolve", { ref: "kaputt" }))).toBe("ref-invalid");
    for (const [tool, input] of [["sealed_list", { scope: "acme" }], ["sealed_resolve", { ref: "groundnote:sealed/acme/s0001" }], ["sealed_resolve", { ref: "groundnote:sealed/acme/s0009" }]] as const) {
      expect(errorOf(await callTool(writer, tool, input)), tool).toBe("channel-not-allowed");
    }
    expect((await route(f, "/v1/sealed/resolve?ref=kaputt", BERTA)).status).toBe(403);

    const reader = await mcp(f);
    expect(errorOf(await callTool(reader, "sealed_list", { scope: "gamma" }))).toBe("scope-not-allowed");
    expect(errorOf(await callTool(reader, "sealed_resolve", { ref: "groundnote:sealed/gamma/s0001" }))).toBe("scope-not-allowed");
    expect(errorOf(await callTool(reader, "sealed_list", { scope: "beta" }))).toBe("sealed-scope-off");
    expect(errorOf(await callTool(reader, "sealed_resolve", { ref: "groundnote:sealed/beta/s0009" }))).toBe("sealed-scope-off");
    // A fresh app: a scope opened once stays open in the store.
    const lockedApp = await app();
    lockedApp.stores.ops.raiseVersionCount("beta", 999);
    const locked = await mcp(lockedApp);
    expect(errorOf(await callTool(locked, "sealed_list", { scope: "beta" }))).toBe("scope-locked");
    expect(errorOf(await callTool(locked, "sealed_resolve", { ref: "groundnote:sealed/beta/s0009" }))).toBe("scope-locked");
  });

  it("keeps a page of long subjects within MCP_ANSWER_MAX_CHARS, and next goes on without a gap", async () => {
    const f = await app();
    const db = f.stores.scopes.open("acme");
    for (let seq = 3; seq <= 62; seq++) {
      const id = `acme-s${String(seq).padStart(4, "0")}`;
      sealedInsert(db, "sealed_entry", entry(seq));
      sealedInsert(db, "sealed_version", sealedVersion(id, 1, { valid_until: "2030-01-31" }));
      sealedInsert(db, "sealed_version_subject", subject(id, 1, 1, { subject_type: "external", subject_ref: `crm:K-${String(seq).padStart(4, "0")}-${"erfunden".repeat(15)}`, by: "person:1" }));
      sealedInsert(db, "sealed_blob", blob(id, 1, 1, ageBlob(`erfunden-${String(seq)}`)));
    }
    // The route answers the whole page of 50; rendered for the model it would be over the MCP budget.
    expect(((await (await route(f, "/v1/sealed?scope=acme")).json()) as { items: unknown[] }).items).toHaveLength(50);
    const client = await mcp(f);
    const first = SealedList.parse(unmarked(structured(await callTool(client, "sealed_list", { scope: "acme" }))));
    expect(first.items.length).toBeLessThan(50);
    const seen: string[] = [];
    let after: string | null = null;
    for (let call = 0; call < 20; call++) {
      const result = await callTool(client, "sealed_list", { scope: "acme", ...(after === null ? {} : { after }) });
      expect(result.isError).not.toBe(true);
      expect(Math.max(text(result).length, JSON.stringify(result.structuredContent).length)).toBeLessThanOrEqual(MCP_ANSWER_MAX_CHARS);
      const page = SealedList.parse(unmarked(structured(result)));
      seen.push(...page.items.map((item) => item.ref));
      if (page.next !== null) expect(page.items.length).toBeLessThan(50);
      after = page.next;
      if (after === null) break;
    }
    expect(seen).toEqual(Array.from({ length: 62 }, (_, i) => `groundnote:sealed/acme/s${String(i + 1).padStart(4, "0")}@1`));
  });

  it("refuses an agent grant: not served, and channel-not-allowed behind the tool", async () => {
    const f = await app();
    const grant = f.stores.ops.createGrant({ kind: "agent", auth: "access-agent", identity: "ci-reader", scopes: ["acme"], rights: ["read"], label: null, expiresInDays: 30 });
    const agent = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ common_name: "ci-reader" }, { aud: AUD.mcp }) });
    clients.push(agent);
    const names = (await agent.listTools()).tools.map((tool) => tool.name);
    for (const name of TOOLS) expect(names).not.toContain(name);
    const h = await mcpWith(agentContext(f, grant), [registerSealedRead]);
    harnesses.push(h);
    expect(errorOf(await h.call("sealed_list", { scope: "acme" }))).toBe("channel-not-allowed");
    expect(errorOf(await h.call("sealed_resolve", { ref: "groundnote:sealed/acme/s0001" }))).toBe("channel-not-allowed");
  });

  it("says in both descriptions, and once in the text of an answer with a day, that the days are the host's word", async () => {
    const f = await app();
    const client = await mcp(f);
    const { tools } = await client.listTools();
    for (const name of TOOLS) {
      const description = tools.find((tool) => tool.name === name)?.description ?? "";
      expect(description, name).toContain(DAYS_SENTENCE);
      expect(description, name).toContain("No answer holds a value, a label or a name; a value is released only under an operation a person signed.");
    }
    const dated = text(await callTool(client, "sealed_resolve", { ref: "groundnote:sealed/acme/s0002@1" }));
    expect(dated.split(DAYS_SENTENCE)).toHaveLength(2);
    expect(text(await callTool(client, "sealed_list", { scope: "acme" })).split(DAYS_SENTENCE)).toHaveLength(2);
    expect(text(await callTool(client, "sealed_resolve", { ref: "groundnote:sealed/acme/s0001" }))).not.toContain(DAYS_SENTENCE);
    expect(text(await callTool(client, "sealed_resolve", { ref: "groundnote:sealed/acme/s0009" }))).not.toContain(DAYS_SENTENCE);
  });

  it("holds no value, label, name, hash or signer, and logs the outcome without a ref", async () => {
    const f = await app();
    const client = await mcp(f);
    const results = [
      await callTool(client, "sealed_list", { scope: "acme" }),
      await callTool(client, "sealed_list", { scope: "acme", subject: "entity/acme-e0001" }),
      await callTool(client, "sealed_resolve", { ref: "groundnote:sealed/acme/s0001" }),
      await callTool(client, "sealed_resolve", { ref: "groundnote:sealed/acme/s0002" }),
    ];
    const db = f.stores.scopes.open("acme");
    const rows = db.prepare("SELECT operation, outcome, refs FROM search_log ORDER BY rowid").all();
    expect(rows).toEqual([
      { operation: "list_sealed", outcome: 200, refs: "[]" },
      { operation: "list_sealed", outcome: 200, refs: "[]" },
      { operation: "resolve_sealed", outcome: 200, refs: "[]" },
      { operation: "resolve_sealed", outcome: 409, refs: "[]" },
    ]);
    const seen = JSON.stringify([results, rows, f.logs]);
    for (const leak of [VALUE, LABEL, NAME, sha256(ageBlob(VALUE)), FINGERPRINT, "statement", "signature"]) expect(seen, leak).not.toContain(leak);
  });
});
