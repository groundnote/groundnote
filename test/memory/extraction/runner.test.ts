import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { FakeExtractionModel } from "../../../src/contracts/fakes/index.js";
import { validFixture } from "../../fixtures/contracts/index.js";
import { ContextPack } from "../../../src/contracts/extraction.js";
import { anthropicModel, apiSchema } from "../../../src/extraction/anthropic.js";
import { CLAUDE_ARGS, claudeCliModel, parseCliAnswer } from "../../../src/extraction/claude-cli.js";
import { ExtractionListener } from "../../../src/extraction/listener.js";
import { ModelExtractionProbe, ModelRunner } from "../../../src/extraction/runner.js";
import { jsonLogger } from "../../../src/log.js";
import { commitment, MODEL, result, seedMeeting, settingsWith, SOURCE, world, type World } from "./setup.js";
import { outputSchema, unwrapAnswer, withRemedy, wrappedSchema } from "../../../src/extraction/prompt.js";
import type { ExtractionModel, ModelLimits, RenderedPrompt } from "../../../src/contracts/extraction.js";

const worlds: World[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
});

function setup(): World {
  const w = world();
  worlds.push(w);
  seedMeeting(w.db);
  new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
  return w;
}

const log = jsonLogger(() => undefined, () => new Date(0));

/**
 * A model that answers within the schema only when it was given one, as a real model does: without it,
 * it guesses the shape and leaves out the discriminator `nothing_found`.
 */
class SchemaBoundModel implements ExtractionModel {
  readonly schemas: (Record<string, unknown> | undefined)[] = [];
  constructor(private readonly valid: string) {}
  complete(_prompt: RenderedPrompt, limits: ModelLimits) {
    this.schemas.push(limits.schema);
    const given = JSON.stringify(limits.schema) === JSON.stringify(outputSchema());
    const parsed = JSON.parse(this.valid) as Record<string, unknown>;
    const text = given ? this.valid : JSON.stringify({ entries: parsed.entries });
    return Promise.resolve({ text, usage: { input_tokens: 1, output_tokens: 1, cost_usd: null } });
  }
}

const UNSUPPORTED = ["$schema", "oneOf", "minLength", "maxLength", "minimum", "maximum", "maxItems"];
function keysOf(node: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(node)) node.forEach((n) => keysOf(n, found));
  else if (node !== null && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      found.add(key === "minItems" && Number(value) > 1 ? "minItems>1" : key);
      if (key === "additionalProperties" && value !== false) found.add("additionalProperties!=false");
      keysOf(value, found);
    }
  }
  return found;
}

describe("ModelRunner with the service as job source (internal runner)", () => {
  it("claims, calls the model once per window and delivers", async () => {
    const w = setup();
    const model = new FakeExtractionModel([result()]);
    const runner = new ModelRunner({ jobs: w.service, model, scopes: ["acme"], name: "internal", log });
    expect(await runner.tick(1)).toBe(1);
    expect(model.prompts).toHaveLength(1);
    expect(w.proposals.proposals).toHaveLength(1);
    expect(w.db.prepare("SELECT runner, state FROM extraction_job").get()).toEqual({ runner: "internal", state: "done" });
  });

  it("tries once more with the remedy in the prompt after a refused output", async () => {
    const w = setup();
    const model = new FakeExtractionModel([result([commitment({ segment: 1 })]), result()]);
    const runner = new ModelRunner({ jobs: w.service, model, scopes: ["acme"], name: "internal", log });
    expect(await runner.tick(1)).toBe(1);
    expect(model.prompts[1]?.user).toContain("YOUR PREVIOUS ANSWER WAS REFUSED");
    expect(model.prompts[1]?.user).toContain("quote-not-found-in-segment");
    expect(w.proposals.proposals).toHaveLength(1);
  });

  it("delivers at the token limit, so the server books the usage and ends the job as failed(token-limit)", async () => {
    const base = settingsWith({ extraction: { enabled: true, model: MODEL, max_tokens_per_job: 1000 } });
    const w = world(base);
    worlds.push(w);
    seedMeeting(w.db);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
    const model = { complete: () => Promise.resolve({ text: result(), usage: { input_tokens: 900, output_tokens: 200, cost_usd: 0.01 } }) };
    expect(await new ModelRunner({ jobs: w.service, model, scopes: ["acme"], name: "internal", log }).tick(1)).toBe(1);
    expect(w.db.prepare("SELECT state, outcome FROM extraction_job").get()).toEqual({ state: "failed", outcome: '{"state":"failed","error":"token-limit"}' });
    expect(w.db.prepare("SELECT sum(cost_usd) AS usd FROM extraction_usage").get()).toEqual({ usd: 0.01 });
  });

  it("replaces an older remedy instead of stacking a second one", () => {
    const once = withRemedy({ system: "S", user: "PACK" }, "first");
    expect(withRemedy(once, "second").user).toBe(withRemedy({ system: "S", user: "PACK" }, "second").user);
  });

  it("hands the claim's output schema to the model, so a schema-bound answer is accepted", async () => {
    const w = setup();
    const model = new SchemaBoundModel(result());
    expect(await new ModelRunner({ jobs: w.service, model, scopes: ["acme"], name: "internal", log }).tick(1)).toBe(1);
    expect(model.schemas[0]).toEqual(outputSchema());
    expect(w.db.prepare("SELECT state FROM extraction_job").get()).toEqual({ state: "done" });
    expect(w.proposals.proposals).toHaveLength(1);
  });

  it("leaves the lease to run out when the model fails", async () => {
    const w = setup();
    const runner = new ModelRunner({ jobs: w.service, model: new FakeExtractionModel([]), scopes: ["acme"], name: "internal", log });
    expect(await runner.tick(1)).toBe(0);
    expect(w.db.prepare("SELECT state FROM extraction_job").get()).toEqual({ state: "claimed" });
  });
});

describe("ModelExtractionProbe", () => {
  const pack = validFixture("extraction/context-pack", "first-version", ContextPack);

  it("checks one pack like a delivered window and proposes nothing", async () => {
    const out = JSON.stringify({
      nothing_found: false,
      entries: [commitment({ segment: 1, quote: "schickst du bis Freitag die Preisliste an den Einkauf", details: { debtor: "entity/acme-e0001", creditor: null, due: "none", due_basis: "stated" } })],
      new_entities: [],
    });
    const probe = new ModelExtractionProbe(new FakeExtractionModel([out]), 10_000);
    const answer = await probe.extract(pack);
    expect(answer.outcome).toEqual({ state: "done", entries: 1 });
  });

  it("gives the model the output schema", async () => {
    const out = JSON.stringify({
      nothing_found: false,
      entries: [commitment({ segment: 1, quote: "schickst du bis Freitag die Preisliste an den Einkauf", details: { debtor: "entity/acme-e0001", creditor: null, due: "none", due_basis: "stated" } })],
      new_entities: [],
    });
    const model = new SchemaBoundModel(out);
    expect((await new ModelExtractionProbe(model, 10_000).extract(pack)).outcome).toEqual({ state: "done", entries: 1 });
    expect(model.schemas[0]).toEqual(outputSchema());
  });

  it("answers rejected_output after the second invalid answer", async () => {
    const probe = new ModelExtractionProbe(new FakeExtractionModel(["kein json", "auch nicht"]), 10_000);
    expect((await probe.extract(pack)).outcome.state).toBe("rejected_output");
  });
});

describe("claudeCliModel", () => {
  it("counts cached input and never a cost", () => {
    const stdout = JSON.stringify({ result: "{}", usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 1, output_tokens: 3 } });
    expect(parseCliAnswer(stdout)).toEqual({ text: "{}", usage: { input_tokens: 16, output_tokens: 3, cost_usd: null } });
    expect(() => parseCliAnswer(JSON.stringify({ result: "x", is_error: true }))).toThrow();
  });

  it("takes the structured answer of --json-schema as the text", () => {
    const stdout = JSON.stringify({ result: "Here it is: {}", structured_output: { answer: { nothing_found: true } }, usage: { input_tokens: 1, output_tokens: 1 } });
    expect(parseCliAnswer(stdout).text).toBe('{"nothing_found":true}');
  });

  it("switches off every tool, MCP server and setting and sends the prompt on stdin only", async () => {
    const calls: { command: string; args: string[] }[] = [];
    let stdin = "";
    const spawnFn = ((command: string, args: string[]) => {
      calls.push({ command, args });
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: new PassThrough() });
      child.stdin.on("data", (c: Buffer) => (stdin += c.toString()));
      child.stdin.on("finish", () => {
        child.stdout.end(JSON.stringify({ result: "ok", usage: { input_tokens: 1, output_tokens: 1 } }));
        setImmediate(() => child.emit("close", 0));
      });
      return child;
    }) as unknown as typeof spawn;
    const model = claudeCliModel({ command: "claude", model: "sonnet", timeoutMs: 1000, spawnFn });
    expect(await model.complete({ system: "SYS", user: "SOURCE TEXT" }, { maxTokens: 10, schema: outputSchema() })).toMatchObject({ text: "ok" });
    expect(calls[0]?.args.slice(0, CLAUDE_ARGS.length)).toEqual([...CLAUDE_ARGS]);
    const at = calls[0]?.args.indexOf("--json-schema") ?? -1;
    expect(at).toBeGreaterThan(0);
    expect(JSON.parse(calls[0]?.args[at + 1] ?? "null")).toEqual(wrappedSchema(outputSchema()));
    expect(calls[0]?.args).toContain("--tools");
    expect(calls[0]?.args.join(" ")).not.toContain("SOURCE TEXT");
    expect(stdin).toBe("SOURCE TEXT");
  });
});

describe("anthropicModel", () => {
  it("sends no tools, the key in the header only, and prices the usage", async () => {
    const seen: { headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    const fetchFn = ((_url: string, init: RequestInit) => {
      seen.push({ headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) as Record<string, unknown> });
      return Promise.resolve(new Response(JSON.stringify({ content: [{ type: "text", text: '{"answer":{}}' }], usage: { input_tokens: 1_000_000, output_tokens: 0 } }), { status: 200 }));
    }) as typeof fetch;
    const model = anthropicModel({ apiKey: "sk-test", model: "claude-sonnet-5-5", fetch: fetchFn, price: { input: 3, output: 15 } });
    expect(await model.complete({ system: "S", user: "U" }, { maxTokens: 500, schema: outputSchema() })).toEqual({ text: "{}", usage: { input_tokens: 1_000_000, output_tokens: 0, cost_usd: 3 } });
    expect(seen[0]?.body).not.toHaveProperty("tools");
    expect(seen[0]?.body.output_config).toEqual({ format: { type: "json_schema", schema: apiSchema(wrappedSchema(outputSchema())) } });
    expect(seen[0]?.body.max_tokens).toBe(500);
    expect(seen[0]?.headers["x-api-key"]).toBe("sk-test");
  });

  it("throws without the key in the message on an HTTP error", async () => {
    const fetchFn = (() => Promise.resolve(new Response("{}", { status: 529 }))) as unknown as typeof fetch;
    const model = anthropicModel({ apiKey: "sk-secret", model: "m", fetch: fetchFn, price: { input: 1, output: 1 } });
    await expect(model.complete({ system: "S", user: "U" }, { maxTokens: 1, schema: outputSchema() })).rejects.toThrow(/^model call failed: http 529$/);
  });
});

describe("wrappedSchema", () => {
  it("puts the result under one object property without the dialect, as a tool input needs", () => {
    const wrapped = wrappedSchema(outputSchema());
    expect(wrapped.type).toBe("object");
    expect(wrapped).not.toHaveProperty("oneOf");
    expect(JSON.stringify(wrapped)).not.toContain("$schema");
    expect(unwrapAnswer({ answer: { nothing_found: true } })).toEqual({ nothing_found: true });
    expect(unwrapAnswer({ nothing_found: true })).toEqual({ nothing_found: true });
  });
});

describe("apiSchema", () => {
  it("drops what the structured output of the Messages API refuses and keeps the shape", () => {
    const keys = keysOf(apiSchema(wrappedSchema(outputSchema())));
    for (const key of [...UNSUPPORTED, "minItems>1", "additionalProperties!=false"]) expect(keys.has(key)).toBe(false);
    expect(keys.has("anyOf")).toBe(true);
    expect(keys.has("required")).toBe(true);
    expect(keys.has("const")).toBe(true);
  });

  it("reads a property's name as a name, not as a keyword", () => {
    const schema = { type: "object", properties: { maximum: { type: "integer", maximum: 3 }, minItems: { type: "string" } }, required: ["maximum", "minItems"] };
    expect(apiSchema(schema)).toEqual({ type: "object", properties: { maximum: { type: "integer" }, minItems: { type: "string" } }, required: ["maximum", "minItems"] });
  });
});
