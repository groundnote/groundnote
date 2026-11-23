import { writeFileSync } from "node:fs";
import { memoryVault } from "../../support/token-vault.js";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../../../src/config/file.js";
import { ANTHROPIC_MESSAGES_URL } from "../../../src/extraction/anthropic.js";
import { ExtractionListener } from "../../../src/extraction/listener.js";
import { jsonLogger } from "../../../src/log.js";
import { currentProfileHash } from "../../../src/extraction/profile.js";
import { extractionSettingsOf, memoryRuntime } from "../../../src/memory/runtime.js";
import { searchSettings } from "../../../src/domain/rules.js";
import { redact } from "../../../src/redaction/redact.js";
import { duplicateCandidates } from "../../../src/search/duplicates.js";
import { resolveOptions } from "../../../src/search/lexical/options.js";
import { validConfig } from "../../support/config.js";
import { addRule, supersede } from "../../search/support.js";
import { closeStores, openStores, tempDir, type Stores } from "../../support/db.js";
import { MODEL, seedMeeting, SEGMENTS, SOURCE } from "../extraction/setup.js";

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

describe("open Message Batches after the switch went off (D415, review R1/S1)", () => {
  const PROVIDER_ID = "msgbatch_open";
  const BATCH = "b00112233aabbccdd";
  const withKey = (name: string): string | undefined => (name === KEY ? "k".repeat(40) : undefined);

  function withOpenBatch(extraction: Record<string, unknown>, secret: (name: string) => string | undefined = withKey) {
    const stores = openStores(tempDir("groundnote-batch-open-"));
    opened.push(stores);
    stores.scopes.create("acme");
    const db = stores.scopes.open("acme");
    const config = parseConfig({
      ...validConfig(),
      scopes: [{ name: "acme", providers_allowed: ["anthropic"] }],
      memory: { extraction: { runner: "external", model: MODEL, api_key_env: KEY, price: { input_usd_per_mtok: 3, output_usd_per_mtok: 15 }, ...extraction } },
    });
    // The job of the profile in force, or of none while extraction is disabled.
    const hash = currentProfileHash(extractionSettingsOf(config)) ?? "a".repeat(64);
    seedMeeting(db);
    db.prepare("INSERT INTO extraction_batch (id, provider_id, state, requests, reserved_usd, submitted_at) VALUES (?, ?, 'in_progress', 1, 0.5, ?)").run(BATCH, PROVIDER_ID, "2026-03-12T11:00:00Z");
    db.prepare(
      "INSERT INTO extraction_job (seq, id, source_id, source_version, profile_hash, state, lane, batch_id, created_at, updated_at) VALUES (1, 'acme-j0001', ?, 1, ?, 'batched', 'batch', ?, ?, ?)",
    ).run(SOURCE, hash, BATCH, "2026-03-12T11:00:00Z", "2026-03-12T11:00:00Z");
    db.prepare("INSERT INTO extraction_claim (job_id, source_id, window_index, window_count, first_segment, last_segment, refs, participants) VALUES ('acme-j0001', ?, 1, 1, 1, 2, '[]', '[]')").run(SOURCE);
    const calls: string[] = [];
    let status = "in_progress";
    const fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : input.toString();
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url.slice(url.lastIndexOf("/") + 1)}`);
      if (method === "DELETE") return Promise.resolve(Response.json({ id: PROVIDER_ID, type: "message_batch_deleted" }));
      if (url.endsWith("/results")) return Promise.resolve(new Response(JSON.stringify({ custom_id: `${BATCH}_j0001_w1`, result: { type: "canceled" } }) + "\n"));
      if (url.endsWith("/cancel")) status = "ended";
      const ended = status === "ended" ? "2026-03-12T12:00:00Z" : null;
      return Promise.resolve(Response.json({ id: PROVIDER_ID, processing_status: status, created_at: "2026-03-12T11:00:00Z", request_counts: { processing: 0, succeeded: 1, errored: 0, canceled: 0, expired: 0 }, expires_at: "2026-03-13T11:00:00Z", ended_at: ended }));
    };
    const start = () => memoryRuntime({ config, feederSecrets: new Map(), ops: stores.ops, scopes: stores.scopes, rerank: null, secret, fetch, now: () => AT, log: jsonLogger(() => undefined), tokenVault: memoryVault() });
    const job = (): unknown => db.prepare("SELECT state, batch_id, json_extract(outcome, '$.error') AS error FROM extraction_job").get();
    return { start, calls, job, db };
  }

  it("cancels and deletes a batch still open with every scope switched off, its job back in the queue", async () => {
    const s = withOpenBatch({ enabled: true });
    await s.start().tick();
    expect(s.calls).toEqual([`GET ${PROVIDER_ID}`, "POST cancel", "GET results", `DELETE ${PROVIDER_ID}`]);
    expect(s.job()).toEqual({ state: "queued", batch_id: null, error: null });
    expect(s.db.prepare("SELECT state FROM extraction_batch").pluck().get()).toBe("deleted");
  });

  it("ends a batch still open after extraction was disabled: canceled, read for its usage, deleted, its job failed(profile-replaced)", async () => {
    const s = withOpenBatch({ enabled: false });
    await s.start().tick();
    expect(s.calls).toEqual([`GET ${PROVIDER_ID}`, "POST cancel", "GET results", `DELETE ${PROVIDER_ID}`]);
    expect(s.job()).toEqual({ state: "failed", batch_id: null, error: "profile-replaced" });
  });

  it("starts beside a scope file it cannot read, logging only the scope and the code", () => {
    const stores = openStores(tempDir("groundnote-batch-broken-"));
    opened.push(stores);
    stores.scopes.create("acme");
    writeFileSync(stores.scopes.path("acme"), "kein sqlite ".repeat(200));
    const config = parseConfig({ ...validConfig(), scopes: [{ name: "acme", providers_allowed: ["anthropic"] }], memory: { extraction: { runner: "external", model: MODEL } } });
    const lines: string[] = [];
    const start = () =>
      memoryRuntime({ config, feederSecrets: new Map(), ops: stores.ops, scopes: stores.scopes, rerank: null, secret: () => undefined, fetch: () => Promise.reject(new Error("no call")), now: () => AT, log: jsonLogger((l) => lines.push(l)), tokenVault: memoryVault() });
    expect(start).not.toThrow();
    const peek = lines.filter((l) => l.includes("extraction-batch-peek-failed"));
    expect(peek).toHaveLength(1);
    expect(peek[0]).toContain('"scope":"acme"');
    expect(peek[0]).toContain('"code":"SQLITE_NOTADB"');
    expect(peek[0]).not.toContain("kein sqlite");
  });

  it("refuses to start while a scope file is only busy or locked, since it may hold an open batch", () => {
    const stores = openStores(tempDir("groundnote-batch-busy-"));
    opened.push(stores);
    stores.scopes.create("acme");
    stores.scopes.peek = () => {
      throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    };
    const config = parseConfig({ ...validConfig(), scopes: [{ name: "acme", providers_allowed: ["anthropic"] }], memory: { extraction: { runner: "external", model: MODEL } } });
    const start = () =>
      memoryRuntime({ config, feederSecrets: new Map(), ops: stores.ops, scopes: stores.scopes, rerank: null, secret: () => undefined, fetch: () => Promise.reject(new Error("no call")), now: () => AT, log: jsonLogger(() => undefined), tokenVault: memoryVault() });
    expect(start).toThrow(/extraction-batch-scope-unreadable: scope acme could not be read for open Message Batches \(SQLITE_BUSY\)/);
  });

  it("refuses to start without the key while a scope file holds an open batch, naming the scope", () => {
    const s = withOpenBatch({ enabled: true }, () => undefined);
    expect(() => s.start()).toThrow(/extraction-batch-key-missing: scope\(s\) acme hold open Message Batches/);
  });
});

describe("a supersede chain whose head was erased, through the runtime read port (D473, R6/S3)", () => {
  const OLD = "Die Preisliste geht immer freitags an den Einkauf.";
  const NEW = "Die Preisliste geht ab sofort donnerstags an den Einkauf.";

  /** Rule A superseded by rule B, both on the words of the meeting; B erased through `redact`, the erasure's entry point, if asked. */
  async function chain(erase: boolean) {
    const stores = openStores(tempDir("groundnote-erased-head-"));
    opened.push(stores);
    stores.scopes.create("acme");
    const db = stores.scopes.open("acme");
    seedMeeting(db);
    const a = addRule(db, { status: "confirmed", statement: OLD, keywords: ["preisliste", "einkauf"], validFrom: "2026-01-05" });
    const b = addRule(db, { status: "confirmed", statement: NEW, keywords: ["preisliste", "einkauf"], validFrom: "2026-03-02", supersedes: a });
    supersede(db, a, b, "2026-03-01");
    const config = parseConfig({
      ...validConfig(),
      scopes: [{ name: "acme", providers_allowed: ["anthropic"] }],
      memory: { extraction: { enabled: true, runner: "internal", model: MODEL, api_key_env: KEY, price: { input_usd_per_mtok: 3, output_usd_per_mtok: 15 } } },
    });
    if (erase) {
      await redact(
        { ops: stores.ops, scopes: stores.scopes, lexical: resolveOptions({}), backup: config.backup, log: jsonLogger(() => undefined), now: () => AT },
        { scope: "acme", targets: [`rule/${b}`], category: "erasure-request", rotateKey: false, decidedBy: "person:1", decidedByIdentity: "anna@example.org", channel: "approval", audit: () => undefined },
      );
    }
    const bodies: string[] = [];
    const fetch = (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      bodies.push(typeof init?.body === "string" ? init.body : "");
      return Promise.resolve(new Response(JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ nothing_found: true }) }], usage: { input_tokens: 10, output_tokens: 2 } }), { status: 200 }));
    };
    const memory = memoryRuntime({ config, feederSecrets: new Map(), ops: stores.ops, scopes: stores.scopes, rerank: null, secret: (name) => (name === KEY ? "k".repeat(40) : undefined), fetch, now: () => AT, log: jsonLogger(() => undefined), tokenVault: memoryVault() });
    new ExtractionListener(memory.extractionSettings, () => AT).stored(db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
    const job = (): unknown => db.prepare("SELECT state, attempts FROM extraction_job").get();
    const candidates = (): string[] =>
      duplicateCandidates(db, { statement: SEGMENTS.map((x) => x.text).join(" "), keywords: [] }, [], searchSettings(config), AT, 20).map((c) => c.row.rule_id);
    return { memory, bodies, job, candidates, a, b };
  }

  it("the runtime's candidate search resolves the hit on A to B, and once B is erased to nothing, not back to A", async () => {
    const kept = await chain(false);
    expect(kept.candidates()).toEqual([kept.b]);
    expect((await chain(true)).candidates()).toEqual([]);
  });

  it("without the erasure, the hit on A resolves to B and B goes into the pack", async () => {
    const s = await chain(false);
    await s.memory.tick();
    expect(s.bodies).toHaveLength(1);
    expect(s.bodies[0]).toContain(`rule/${s.b}@`);
    expect(s.bodies[0]).not.toContain(OLD);
  });

  it("with B erased, the claim holds neither B nor A in its place, the window goes out once and the job ends instead of circling", async () => {
    const s = await chain(true);
    await s.memory.tick();
    await s.memory.tick();
    await s.memory.tick();
    expect(s.bodies).toHaveLength(1);
    expect(s.bodies[0]).not.toContain(`rule/${s.b}`);
    expect(s.bodies[0]).not.toContain(`rule/${s.a}`);
    expect(s.bodies[0]).not.toContain(OLD);
    expect(s.job()).toEqual({ state: "empty", attempts: 0 });
  });
});
