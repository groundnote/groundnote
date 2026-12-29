import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { FakeExtractionModel } from "../../../src/contracts/fakes/index.js";
import { validFixture } from "../../fixtures/contracts/index.js";
import { ClaimedJob, ContextPack, ExtractionResult } from "../../../src/contracts/extraction.js";
import { ApiResult, apiFormSchema, DETAILS_GUIDE, fromApiForm } from "../../../src/extraction/api-form.js";
import { anthropicModel, apiSchema } from "../../../src/extraction/anthropic.js";
import { CLAUDE_ARGS, claudeCliModel, parseCliAnswer } from "../../../src/extraction/claude-cli.js";
import { inputFactorOf, inputTokens } from "../../../src/extraction/estimate.js";
import { chargeOf } from "../../../src/extraction/usage.js";
import { health, measureOpen, reservationOf } from "../../../src/extraction/jobs.js";
import { ExtractionListener } from "../../../src/extraction/listener.js";
import { currentProfileHash } from "../../../src/extraction/profile.js";
import { reservationsUsd } from "../../../src/config/memory/index.js";
import { ModelExtractionProbe, ModelRunner, type JobSource } from "../../../src/extraction/runner.js";
import { DEFAULT_RELATION_KINDS } from "../../../src/graph/config.js";
import { jsonLogger } from "../../../src/log.js";
import { tombstone } from "../../support/redaction.js";
import { HttpJobSource } from "../../../src/extraction/http-jobs.js";
import { commitment, MODEL, result, seedMeeting, settingsWith, SOURCE, world, type World } from "./setup.js";
import { outputSchema, renderPrompt, unwrapAnswer, withRemedy, wrappedSchema } from "../../../src/extraction/prompt.js";
import type { ExtractionModel, ModelLimits, RenderedPrompt, Usage } from "../../../src/contracts/extraction.js";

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

interface RetryLog {
  level: string;
  job: string;
  attempt: number;
  issues: Record<string, number>;
}

function retryLogs(lines: readonly string[]): RetryLog[] {
  return lines.map((line) => JSON.parse(line) as RetryLog & { event: string }).filter((entry) => entry.event === "extraction-output-retry");
}

/** The service as job source, but its first answer refuses the output with the given issues. */
function refusingOnce(w: World, issues: string[]): JobSource {
  let refused = false;
  return {
    claim: (request) => w.service.claim(request),
    deliver: (job, request) => {
      if (refused) return w.service.deliver(job, request);
      refused = true;
      return Promise.resolve({ ok: true, response: { outcome: { state: "rejected_output", issues }, retry: { remedy: "fix it", lease_until: "1970-01-01T00:10:00.000Z", windows: [1] } } });
    },
  };
}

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

  it("calls only the refused window again with the remedy and delivers the held output of the other (D436)", async () => {
    const w = world();
    worlds.push(w);
    // About 28 500 characters a part: the first window holds parts 1 and 2, the second part 3 (WINDOW_MAX_CHARS).
    const long = (n: number) => ({ n, start_s: n * 60, speaker: "Anna Beispiel", text: `Teil ${String(n)} der Besprechung bei der Beispiel Energie GmbH: ${"Abschlag Strom ".repeat(1900)}` });
    seedMeeting(w.db, SOURCE, [long(1), long(2), long(3)]);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
    const nothing = JSON.stringify({ nothing_found: true });
    const model = new FakeExtractionModel([nothing, "{}", nothing]);
    expect(await new ModelRunner({ jobs: w.service, model, scopes: ["acme"], name: "internal", log }).tick(1)).toBe(1);
    expect(model.prompts).toHaveLength(3);
    expect(model.prompts[2]?.user).toContain("YOUR PREVIOUS ANSWER WAS REFUSED");
    expect(model.prompts[2]?.user).toContain("Teil 3 der Besprechung");
    expect(model.prompts[2]?.user).not.toContain("Teil 1 der Besprechung");
    expect(w.db.prepare("SELECT state FROM extraction_job").pluck().get()).toBe("empty");
  });

  it("sends no further window once the source was erased after the first; the job ends skipped(source-redacted) with the first call's usage only (D473)", async () => {
    const w = world();
    worlds.push(w);
    const long = (n: number) => ({ n, start_s: n * 60, speaker: "Anna Beispiel", text: `Teil ${String(n)} der Besprechung bei der Beispiel Energie GmbH: ${"Abschlag Strom ".repeat(1900)}` });
    seedMeeting(w.db, SOURCE, [long(1), long(2), long(3)]);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
    const prompts: RenderedPrompt[] = [];
    const model: ExtractionModel = {
      complete: (prompt) => {
        prompts.push(prompt);
        // the erasure commits while the first window's call runs
        if (prompts.length === 1) tombstone(w.db, `source/${SOURCE}`);
        return Promise.resolve({ text: JSON.stringify({ nothing_found: true }), usage: { input_tokens: 10, output_tokens: 1, cost_usd: 0.001 } });
      },
    };
    expect(await new ModelRunner({ jobs: w.service, model, scopes: ["acme"], name: "internal", log }).tick(1)).toBe(0);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.user).not.toContain("Teil 3 der Besprechung");
    expect(w.db.prepare("SELECT outcome FROM extraction_job").pluck().get()).toBe('{"state":"skipped","reason":"source-redacted"}');
    expect(w.db.prepare("SELECT coalesce(sum(input_tokens), 0) FROM extraction_usage").pluck().get()).toBe(10);
  });

  it("sends nothing of the second job of a tick whose source was erased while the first ran; it ends skipped(source-redacted) without usage (D473)", async () => {
    const w = world();
    worlds.push(w);
    const other = "jamie:m2";
    seedMeeting(w.db);
    seedMeeting(w.db, other, [{ n: 1, start_s: 0, speaker: "Bernd Muster", text: "Die Ösen kommen ab sofort nur noch in Kartons zu zehn Stück." }]);
    const listener = new ExtractionListener(w.settings, () => w.now.at);
    listener.stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
    listener.stored(w.db, { scope: "acme", source_id: other, version: 1, extract: true });
    const prompts: RenderedPrompt[] = [];
    let erased: string | null = null;
    const model: ExtractionModel = {
      complete: (prompt) => {
        prompts.push(prompt);
        // the erasure of the job not running now commits while this one's call runs
        if (erased === null) {
          erased = prompt.user.includes("Ösen") ? SOURCE : other;
          tombstone(w.db, `source/${erased}`);
        }
        return Promise.resolve({ text: JSON.stringify({ nothing_found: true }), usage: { input_tokens: 10, output_tokens: 1, cost_usd: 0.001 } });
      },
    };
    await new ModelRunner({ jobs: w.service, model, scopes: ["acme"], name: "internal", log }).tick(2);
    expect(prompts).toHaveLength(1);
    // the delivery books what was sent: nothing, so tokens and cost stay 0
    const ended = w.db
      .prepare("SELECT outcome, (SELECT coalesce(sum(input_tokens + output_tokens), 0) + coalesce(sum(cost_usd), 0) FROM extraction_usage u WHERE u.job_id = j.id) AS usage FROM extraction_job j WHERE source_id = ?")
      .get(erased);
    expect(ended).toEqual({ outcome: '{"state":"skipped","reason":"source-redacted"}', usage: 0 });
  });

  it("a candidate rule erased after the first window: no further window, the claim is released with the usage booked, and a new claim builds the packs without it (D473)", async () => {
    const w = world();
    worlds.push(w);
    const long = (n: number) => ({ n, start_s: n * 60, speaker: "Anna Beispiel", text: `Teil ${String(n)} der Besprechung bei der Beispiel Energie GmbH: ${"Abschlag Strom ".repeat(1900)}` });
    const candidate = { ref: "rule/acme-0001@1", kind: "rule" as const, statement: "Erfundene Kandidatenregel zu den Ösen.", said_at: "2026-03-01T10:00:00Z" };
    // a read port that still returns the rule after its erasure: the claim leaves it out itself
    w.entries.candidates = () => Promise.resolve([candidate]);
    seedMeeting(w.db, SOURCE, [long(1), long(2), long(3)]);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
    const prompts: RenderedPrompt[] = [];
    const model: ExtractionModel = {
      complete: (prompt) => {
        prompts.push(prompt);
        if (prompts.length === 1) tombstone(w.db, "rule/acme-0001");
        return Promise.resolve({ text: JSON.stringify({ nothing_found: true }), usage: { input_tokens: 10, output_tokens: 1, cost_usd: 0.001 } });
      },
    };
    expect(await new ModelRunner({ jobs: w.service, model, scopes: ["acme"], name: "internal", log }).tick(1)).toBe(0);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.user).toContain(candidate.statement);
    expect(w.db.prepare("SELECT state, attempts, outcome FROM extraction_job").get()).toEqual({ state: "queued", attempts: 0, outcome: null });
    expect(w.db.prepare("SELECT coalesce(sum(input_tokens), 0) FROM extraction_usage").pluck().get()).toBe(10);
    expect(w.db.prepare("SELECT count(*) FROM extraction_claim").pluck().get()).toBe(0);
    // the next claim is built without the rule and runs to its end instead of being released again
    const runner = new ModelRunner({ jobs: w.service, model, scopes: ["acme"], name: "internal", log });
    expect(await runner.tick(1)).toBe(1);
    expect(prompts.length).toBeGreaterThan(2);
    expect(prompts.slice(1).some((p) => p.user.includes(candidate.statement))).toBe(false);
    expect(w.db.prepare("SELECT state FROM extraction_job").pluck().get()).toBe("empty");
    expect(await runner.tick(1)).toBe(0);
  });

  it("a job source without withdrawnBeforeSend, as the external runner's, still sends every window after an erasure; deliver ends it skipped (D473, contract unchanged)", async () => {
    const w = world();
    worlds.push(w);
    const long = (n: number) => ({ n, start_s: n * 60, speaker: "Anna Beispiel", text: `Teil ${String(n)} der Besprechung: ${"Abschlag Strom ".repeat(1900)}` });
    seedMeeting(w.db, SOURCE, [long(1), long(2), long(3)]);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
    expect("withdrawnBeforeSend" in new HttpJobSource("https://groundnote.example.org", { kind: "bearer", token: "t" }, fetch)).toBe(false);
    const prompts: RenderedPrompt[] = [];
    const model: ExtractionModel = {
      complete: (prompt) => {
        prompts.push(prompt);
        if (prompts.length === 1) tombstone(w.db, `source/${SOURCE}`);
        return Promise.resolve({ text: JSON.stringify({ nothing_found: true }), usage: { input_tokens: 10, output_tokens: 1, cost_usd: 0.001 } });
      },
    };
    const jobs: JobSource = { claim: (r) => w.service.claim(r), deliver: (j, r) => w.service.deliver(j, r) };
    await new ModelRunner({ jobs, model, scopes: ["acme"], name: "mini", log }).tick(1);
    expect(prompts).toHaveLength(2);
    expect(w.db.prepare("SELECT outcome FROM extraction_job").pluck().get()).toBe('{"state":"skipped","reason":"source-redacted"}');
    expect(w.db.prepare("SELECT coalesce(sum(input_tokens), 0) FROM extraction_usage").pluck().get()).toBe(20);
  });

  it("holds what the claim granted when the estimate falls short: no call past it, the job ends token-estimate-exhausted below its limit (security findings runner.ts, jobs.ts; D451)", async () => {
    // 104 000 is the mark of the estimate in force: 2 × (60 000 / 3 × 2.4 + 4 000), one window of WINDOW_MAX_CHARS with its retry.
    const w = world(settingsWith({ extraction: { enabled: true, model: MODEL, max_tokens_per_job: 400_000 } }));
    worlds.push(w);
    const long = (n: number) => ({ n, start_s: n * 60, speaker: "Anna Beispiel", text: `Teil ${String(n)} bei der Beispiel Energie GmbH: ${"Abschlag Strom ".repeat(3600)}` });
    seedMeeting(w.db, SOURCE, [long(1), long(2)]);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
    const caps: number[] = [];
    const call = { input_tokens: 300_000, output_tokens: 200, cost_usd: 0.01 };
    const model = {
      complete: (_prompt: RenderedPrompt, limits: ModelLimits) => {
        caps.push(limits.maxTokens);
        return Promise.resolve({ text: JSON.stringify({ nothing_found: true }), usage: call });
      },
    };
    expect(await new ModelRunner({ jobs: w.service, model, scopes: ["acme"], name: "internal", log }).tick(1)).toBe(1);
    const granted = w.db.prepare("SELECT need_tokens FROM extraction_job").pluck().get() as number;
    expect(granted).toBeLessThan(call.input_tokens + call.output_tokens);
    expect(caps).toHaveLength(1);
    expect(caps[0]).toBeLessThan(granted);
    expect(w.db.prepare("SELECT outcome FROM extraction_job").pluck().get()).toBe('{"state":"failed","error":"token-estimate-exhausted:104000"}');
    const used = w.db.prepare("SELECT sum(input_tokens + output_tokens) FROM extraction_usage").pluck().get() as number;
    expect(used).toBeLessThanOrEqual(granted + call.input_tokens + call.output_tokens);
  });

  it("counts a call read back from the cache at the read price against the grant, so the retry of a refused output still runs (D449)", async () => {
    const w = setup();
    const need = () => w.db.prepare("SELECT need_tokens FROM extraction_job").pluck().get() as number;
    const answers = ["{}", JSON.stringify({ nothing_found: true })];
    let read = 0;
    const model = {
      complete: () => {
        // As `claude -p` reports it: the whole grant read from the cache, which costs a tenth of uncached input.
        read = need();
        const usage = { input_tokens: read + 100, output_tokens: 100, cache_read_input_tokens: read, cache_creation_input_tokens: 0, cost_usd: null };
        return Promise.resolve({ text: answers.shift() ?? "{}", usage });
      },
    };
    expect(await new ModelRunner({ jobs: w.service, model, scopes: ["acme"], name: "internal", log }).tick(1)).toBe(1);
    expect(answers).toHaveLength(0);
    expect(w.db.prepare("SELECT state FROM extraction_job").pluck().get()).toBe("empty");
    // claude-sonnet-5-5 reads at 0.2 of 2 USD per million: a tenth.
    expect(w.db.prepare("SELECT sum(charged_tokens) FROM extraction_usage").pluck().get()).toBe(2 * (200 + Math.ceil(read / 10)));
  });

  it("takes the charge from the price of the configured model, and counts in full without a price (D449)", () => {
    // claude-opus-5-5: reads at 0.20 and writes at 5 of 4 USD per million; claude-sonnet-5-5: 0.20 and 2.50 of 2.
    expect(chargeOf({ model: "claude-opus-5-5" })).toEqual({ cache_read: 0.05, cache_write: 1.25 });
    expect(chargeOf({ model: "claude-sonnet-5-5" })).toEqual({ cache_read: 0.1, cache_write: 1.25 });
    expect(chargeOf({ model: "unbekannt" })).toEqual({ cache_read: 1, cache_write: 1 });
  });

  it("takes the input factor from the runner that calls the lane: the subscription runner's only on the live lane (D450, review R3)", () => {
    expect(inputFactorOf("external", "live")).toBe(2.4);
    expect(inputFactorOf("external", "batch")).toBe(1);
    expect(inputFactorOf("internal", "live")).toBe(1);
  });

  it("grants the subscription runner what `claude -p` charges for a window read through the cache, so the retry of a refused output still runs (D450)", async () => {
    const w = setup();
    const answers = ["{}", JSON.stringify({ nothing_found: true })];
    const model = {
      complete: (prompt: RenderedPrompt, limits: ModelLimits) => {
        // As measured with a cold cache (D450): the prompt written once and read back once, 1.75 and 1.68 times its estimate.
        const estimate = inputTokens(prompt, limits.schema, 1);
        const written = Math.ceil(estimate * 1.75);
        const read = Math.ceil(estimate * 1.68);
        const usage = { input_tokens: written + read + 4, output_tokens: 1_300, cache_read_input_tokens: read, cache_creation_input_tokens: written, cost_usd: null };
        return Promise.resolve({ text: answers.shift() ?? "{}", usage });
      },
    };
    expect(w.settings.memory.extraction.runner).toBe("external");
    expect(await new ModelRunner({ jobs: w.service, model, scopes: ["acme"], name: "external", log }).tick(1)).toBe(1);
    expect(answers).toHaveLength(0);
    expect(w.db.prepare("SELECT state FROM extraction_job").pluck().get()).toBe("empty");
  });

  it("keeps two parallel claims within the rest of the month when the model spends more than estimated: at most one call over each grant (security finding jobs.ts)", async () => {
    const w = world(settingsWith({ extraction: { enabled: true, model: MODEL }, budgets: { extraction_usd_month: 100 } }));
    worlds.push(w);
    const long = (n: number) => ({ n, start_s: n * 60, speaker: "Anna Beispiel", text: `Teil ${String(n)} bei der Beispiel Energie GmbH: ${"Abschlag Strom ".repeat(600)}` });
    for (const id of [SOURCE, "jamie:m2"]) {
      seedMeeting(w.db, id, [1, 2, 3, 4, 5, 6].map(long));
      new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: id, version: 1, extract: true });
    }
    measureOpen(w.db, "acme", w.settings);
    const reserveUsd = reservationsUsd(w.settings.memory.extraction);
    if (reserveUsd === undefined) throw new Error("a model with a price expected");
    const needs = w.db.prepare("SELECT need_tokens FROM extraction_job").pluck().all() as number[];
    // The rest of the month holds exactly the two reservations.
    const rest = needs.reduce((sum, need) => sum + reservationOf({ reserveUsd, limits: w.settings.memory.extraction.max_tokens_per_job }, "jamie", need), 0);
    w.settings.memory.budgets.extraction_usd_month = rest;
    // Each call spends far more output than estimated; at the list price of claude-sonnet-5-5 (2 and 10 USD per million).
    const call = { input_tokens: 200, output_tokens: 60_000, cost_usd: null };
    const callUsd = (call.input_tokens * 2 + call.output_tokens * 10) / 1_000_000;
    const model = { complete: () => Promise.resolve({ text: JSON.stringify({ nothing_found: true }), usage: call }) };
    expect(await new ModelRunner({ jobs: w.service, model, scopes: ["acme"], name: "internal", log }).tick(2)).toBe(2);
    expect(w.db.prepare("SELECT count(DISTINCT job_id) FROM extraction_usage").pluck().get()).toBe(2);
    expect(health(w.db, currentProfileHash(w.settings), "Europe/Berlin", w.now.at).spent_usd_month).toBeLessThanOrEqual(rest + 2 * callUsd);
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
    const base = settingsWith({ extraction: { enabled: true, model: MODEL, max_tokens_per_job: 100_000 } });
    const w = world(base);
    worlds.push(w);
    seedMeeting(w.db);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
    const model = { complete: () => Promise.resolve({ text: result(), usage: { input_tokens: 99_900, output_tokens: 200, cost_usd: 0.01 } }) };
    expect(await new ModelRunner({ jobs: w.service, model, scopes: ["acme"], name: "internal", log }).tick(1)).toBe(1);
    expect(w.db.prepare("SELECT state, outcome FROM extraction_job").get()).toEqual({ state: "failed", outcome: '{"state":"failed","error":"token-limit:100000"}' });
    expect(w.db.prepare("SELECT sum(cost_usd) AS usd FROM extraction_usage").get()).toEqual({ usd: 0.01 });
  });

  it("sums the cache split over the windows of a job, a window without it counting as 0", async () => {
    const one = validFixture("extraction/claimed-job", "one-window", ClaimedJob);
    const first = one.windows[0];
    if (first === undefined) throw new Error("fixture without a window");
    const job: ClaimedJob = { ...one, windows: [first, { ...first, pack: { ...first.pack, window: { ...first.pack.window, index: 2 } } }] };
    const delivered: Usage[] = [];
    const jobs: JobSource = {
      claim: () => Promise.resolve([job]),
      deliver: (_job, request) => {
        delivered.push(request.usage);
        return Promise.resolve({ ok: false, error: "lease-expired" });
      },
    };
    const answers: Usage[] = [
      { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 60, cache_creation_input_tokens: 30, cost_usd: null },
      { input_tokens: 50, output_tokens: 5, cost_usd: null },
    ];
    const model = { complete: () => Promise.resolve({ text: result(), usage: answers.shift() ?? { input_tokens: 0, output_tokens: 0, cost_usd: null } }) };
    await new ModelRunner({ jobs, model, scopes: ["acme"], name: "internal", log }).tick(1);
    expect(delivered).toEqual([{ input_tokens: 150, output_tokens: 15, cache_read_input_tokens: 60, cache_creation_input_tokens: 30, cost_usd: null }]);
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

  it("logs the normalized codes of a refused output once before the retry", async () => {
    const w = setup();
    const lines: string[] = [];
    const model = new FakeExtractionModel([result([commitment({ segment: 1 }), commitment({ segment: 1 })]), result()]);
    const runner = new ModelRunner({ jobs: w.service, model, scopes: ["acme"], name: "internal", log: jsonLogger((line) => lines.push(line), () => new Date(0)) });
    expect(await runner.tick(1)).toBe(1);
    const retries = retryLogs(lines);
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({ level: "warn", attempt: 0, issues: { "entries[].quote: quote-not-found-in-segment": 2 } });
    expect(typeof retries[0]?.job).toBe("string");
  });

  it("logs no retry when the first output is accepted", async () => {
    const w = setup();
    const lines: string[] = [];
    const runner = new ModelRunner({ jobs: w.service, model: new FakeExtractionModel([result()]), scopes: ["acme"], name: "internal", log: jsonLogger((line) => lines.push(line), () => new Date(0)) });
    expect(await runner.tick(1)).toBe(1);
    expect(retryLogs(lines)).toEqual([]);
  });

  it("logs only issues of a known form and counts any other as unrecognized", async () => {
    const w = setup();
    const lines: string[] = [];
    const issues = [
      'window 2, entries[3].quote: Zitat "geheim"\nzweite Zeile <b>€</b>',
      "window 2, entries[3].quote: Quote-Not-Found",
      "entries: refused by intake (secret-detected)",
      "window 1, new_entities[0].type: entity-type-unknown, use one of person, organization",
      "window 1, entries[0].details.value: schema-custom (key and value are set together)",
      "window 1, entries[0].details.value: schema-custom (Key and value)",
      "window 1, entries[2].links[1]: ref-not-in-pack",
      "window 1, (root): schema-invalid_type",
      "window 1: output-not-json",
      `window 1, entries[0].details: ${"x".repeat(200)}`,
    ];
    const runner = new ModelRunner({ jobs: refusingOnce(w, issues), model: new FakeExtractionModel([result(), result()]), scopes: ["acme"], name: "internal", log: jsonLogger((line) => lines.push(line), () => new Date(0)) });
    expect(await runner.tick(1)).toBe(1);
    expect(retryLogs(lines)[0]?.issues).toEqual({
      unrecognized: 4,
      "entries: refused by intake (secret-detected)": 1,
      "new_entities[].type: entity-type-unknown": 1,
      "entries[].details.value: schema-custom (key and value are set together)": 1,
      "entries[].links[]: ref-not-in-pack": 1,
      "(root): schema-invalid_type": 1,
      "output-not-json": 1,
    });
  });

  it("counts codes that name a prototype key like any other", async () => {
    const w = setup();
    const lines: string[] = [];
    const issues = ["window 1: constructor", "window 2: constructor", "window 1: tostring"];
    const runner = new ModelRunner({ jobs: refusingOnce(w, issues), model: new FakeExtractionModel([result(), result()]), scopes: ["acme"], name: "internal", log: jsonLogger((line) => lines.push(line), () => new Date(0)) });
    expect(await runner.tick(1)).toBe(1);
    expect(retryLogs(lines)[0]?.issues).toEqual({ constructor: 2, tostring: 1 });
  });

  it("logs at most 30 codes", async () => {
    const w = setup();
    const lines: string[] = [];
    const issues = Array.from({ length: 40 }, (_, i) => `window 1, entries[${String(i)}].quote: code-${String(i)}`);
    const runner = new ModelRunner({ jobs: refusingOnce(w, issues), model: new FakeExtractionModel([result(), result()]), scopes: ["acme"], name: "internal", log: jsonLogger((line) => lines.push(line), () => new Date(0)) });
    expect(await runner.tick(1)).toBe(1);
    expect(Object.keys(retryLogs(lines)[0]?.issues ?? {})).toHaveLength(30);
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
    const probe = new ModelExtractionProbe(new FakeExtractionModel([out]), { jamie: 10_000, mail: 10_000, chat: 10_000, notion: 10_000 }, DEFAULT_RELATION_KINDS);
    const answer = await probe.extract(pack);
    expect(answer.outcome).toEqual({ state: "done", entries: 1 });
  });

  it("names the instance's relation kinds to the model and drops a relation of another one, as a delivery does (D501)", async () => {
    const relations = [{ kind: "customer", name: "Einkauf", ref: null }, { kind: "hersteller", name: "Muster", ref: null }];
    const out = JSON.stringify({
      nothing_found: false,
      entries: [commitment({ segment: 1, quote: "schickst du bis Freitag die Preisliste an den Einkauf", details: { debtor: "entity/acme-e0001", creditor: null, due: "none", due_basis: "stated" }, relations })],
      new_entities: [],
    });
    const prompts: string[] = [];
    const model: ExtractionModel = { complete: (prompt) => (prompts.push(prompt.user), Promise.resolve({ text: prompts.length === 1 ? "kein json" : out, usage: { input_tokens: 1, output_tokens: 1, cost_usd: null } })) };
    const answer = await new ModelExtractionProbe(model, { jamie: 10_000, mail: 10_000, chat: 10_000, notion: 10_000 }, ["hersteller"]).extract(pack);
    expect(prompts.map((p) => p.split("\n").find((line) => line.startsWith("RELATION KINDS")))).toEqual(["RELATION KINDS hersteller", "RELATION KINDS hersteller"]);
    expect(answer.entries.map((e) => e.relations)).toEqual([[relations[1]]]);
  });

  it("gives the model the output schema", async () => {
    const out = JSON.stringify({
      nothing_found: false,
      entries: [commitment({ segment: 1, quote: "schickst du bis Freitag die Preisliste an den Einkauf", details: { debtor: "entity/acme-e0001", creditor: null, due: "none", due_basis: "stated" } })],
      new_entities: [],
    });
    const model = new SchemaBoundModel(out);
    expect((await new ModelExtractionProbe(model, { jamie: 10_000, mail: 10_000, chat: 10_000, notion: 10_000 }, DEFAULT_RELATION_KINDS).extract(pack)).outcome).toEqual({ state: "done", entries: 1 });
    expect(model.schemas[0]).toEqual(outputSchema());
  });

  it("calls the model with the limit of the pack's kind of source, and refuses a kind without one", async () => {
    const limits: number[] = [];
    const model = { complete: (_: unknown, l: { maxTokens: number }) => (limits.push(l.maxTokens), Promise.resolve({ text: "kein json", usage: { input_tokens: 1, output_tokens: 1, cost_usd: null } })) };
    const probe = new ModelExtractionProbe(model, { jamie: 4000, mail: 3000, chat: 2000, notion: 1000 }, DEFAULT_RELATION_KINDS);
    await probe.extract({ ...pack, source: { ...pack.source, kind: "chat" } });
    expect(limits).toEqual([2000, 2000]);
    await expect(probe.extract({ ...pack, source: { ...pack.source, kind: "manual" } })).rejects.toThrow(TypeError);
  });

  it("answers rejected_output after the second invalid answer", async () => {
    const probe = new ModelExtractionProbe(new FakeExtractionModel(["kein json", "auch nicht"]), { jamie: 10_000, mail: 10_000, chat: 10_000, notion: 10_000 }, DEFAULT_RELATION_KINDS);
    expect((await probe.extract(pack)).outcome.state).toBe("rejected_output");
  });
});

describe("claudeCliModel", () => {
  it("counts cached input and never a cost", () => {
    const stdout = JSON.stringify({ result: "{}", usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 1, output_tokens: 3 } });
    expect(parseCliAnswer(stdout)).toEqual({
      text: "{}",
      usage: { input_tokens: 16, output_tokens: 3, cache_read_input_tokens: 5, cache_creation_input_tokens: 1, cost_usd: null },
    });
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
      const text = JSON.stringify({ nothing_found: true, entries: [], new_entities: [] });
      return Promise.resolve(new Response(JSON.stringify({ content: [{ type: "text", text }], usage: { input_tokens: 1_000_000, output_tokens: 0 } }), { status: 200 }));
    }) as typeof fetch;
    const model = anthropicModel({ apiKey: "sk-test", model: "claude-sonnet-5-5", fetch: fetchFn, price: { input_usd_per_mtok: 3, output_usd_per_mtok: 15 } });
    expect(await model.complete({ system: "S", user: "U" }, { maxTokens: 500, schema: outputSchema() })).toEqual({
      text: '{"nothing_found":true}',
      usage: { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cost_usd: 3 },
    });
    expect(seen[0]?.body).not.toHaveProperty("tools");
    expect(seen[0]?.body.output_config).toEqual({ format: { type: "json_schema", schema: apiSchema(apiFormSchema()) } });
    expect(seen[0]?.body.max_tokens).toBe(500);
    expect(seen[0]?.headers["x-api-key"]).toBe("sk-test");
  });

  it("caches the rendered system prompt as it is, with no breakpoint in the user part", async () => {
    const prompt = renderPrompt(validFixture("extraction/context-pack", "first-version", ContextPack), DEFAULT_RELATION_KINDS);
    let body: Record<string, unknown> = {};
    const fetchFn = ((_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string) as Record<string, unknown>;
      return Promise.resolve(new Response(JSON.stringify({ content: [{ type: "text", text: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 }));
    }) as typeof fetch;
    await anthropicModel({ apiKey: "k", model: "m", fetch: fetchFn, price: { input_usd_per_mtok: 1, output_usd_per_mtok: 1 } }).complete(prompt, { maxTokens: 1, schema: outputSchema() });
    expect(body.system).toEqual([{ type: "text", text: prompt.system, cache_control: { type: "ephemeral" } }]);
    expect(body.messages).toEqual([{ role: "user", content: prompt.user }]);
  });

  it("counts cache reads and writes as input and books them at their own rates", async () => {
    const usage = { input_tokens: 100_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 200_000, output_tokens: 10_000 };
    const fetchFn = (() => Promise.resolve(new Response(JSON.stringify({ content: [{ type: "text", text: "{}" }], usage }), { status: 200 }))) as unknown as typeof fetch;
    const opus = { input_usd_per_mtok: 4, output_usd_per_mtok: 20, cache_read_usd_per_mtok: 0.2, cache_write_usd_per_mtok: 5 };
    const answer = await anthropicModel({ apiKey: "k", model: "claude-opus-5-5", fetch: fetchFn, price: opus }).complete({ system: "S", user: "U" }, { maxTokens: 1, schema: outputSchema() });
    expect(answer.usage).toMatchObject({ input_tokens: 1_300_000, output_tokens: 10_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 200_000 });
    // 100 000 × 4 + 1 000 000 × 0.2 + 200 000 × 5 + 10 000 × 20, per million.
    expect(answer.usage.cost_usd).toBeCloseTo(1.8, 10);
  });

  it("throws without the key in the message on an HTTP error", async () => {
    const fetchFn = (() => Promise.resolve(new Response("{}", { status: 529 }))) as unknown as typeof fetch;
    const model = anthropicModel({ apiKey: "sk-secret", model: "m", fetch: fetchFn, price: { input_usd_per_mtok: 1, output_usd_per_mtok: 1 } });
    await expect(model.complete({ system: "S", user: "U" }, { maxTokens: 1, schema: outputSchema() })).rejects.toThrow(/^model call failed: http 529$/);
  });
});

/** Parameters of a schema the Messages API counts against its limits: with a union, and not required. */
function complexity(schema: unknown): { unions: number; optional: number } {
  let unions = 0;
  let optional = 0;
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node === null || typeof node !== "object") return;
    const o = node as Record<string, unknown>;
    if ("anyOf" in o || "oneOf" in o || Array.isArray(o.type)) unions += 1;
    if (o.properties !== null && typeof o.properties === "object") {
      const required = new Set(Array.isArray(o.required) ? o.required : []);
      optional += Object.keys(o.properties).filter((name) => !required.has(name)).length;
    }
    Object.values(o).forEach(walk);
  };
  walk(schema);
  return { unions, optional };
}

describe("the schema of the API runner", () => {
  async function sentSchema(): Promise<unknown> {
    let sent: unknown;
    const fetchFn = ((_url: string, init: RequestInit) => {
      sent = (JSON.parse(init.body as string) as { output_config: { format: { schema: unknown } } }).output_config.format.schema;
      return Promise.resolve(new Response(JSON.stringify({ content: [{ type: "text", text: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 }));
    }) as typeof fetch;
    await anthropicModel({ apiKey: "k", model: "m", fetch: fetchFn, price: { input_usd_per_mtok: 1, output_usd_per_mtok: 1 } }).complete({ system: "S", user: "U" }, { maxTokens: 1, schema: outputSchema() });
    return sent;
  }

  it("has no optional field and at most 16 union parameters, which the API compiles (probe of 2026-11-07)", async () => {
    const sent = await sentSchema();
    const { unions, optional } = complexity(sent);
    expect(optional).toBe(0);
    expect(unions).toBeLessThanOrEqual(16);
    expect(JSON.stringify(sent)).not.toContain('"$schema"');
  });

  it("names every field of the contract's entry, and every details field of every kind in the guide", () => {
    const contract = outputSchema() as { oneOf: { properties: Record<string, { items?: { oneOf: { properties: Record<string, { properties?: Record<string, unknown> }> }[] } }> }[] };
    const variants = contract.oneOf[1]?.properties.entries?.items?.oneOf ?? [];
    expect(variants).toHaveLength(8);
    const api = apiFormSchema() as { properties: { entries: { items: { properties: Record<string, unknown> } } } };
    const apiKeys = Object.keys(api.properties.entries.items.properties).sort();
    for (const variant of variants) {
      expect(Object.keys(variant.properties).sort()).toEqual(apiKeys);
      for (const field of Object.keys(variant.properties.details?.properties ?? {})) expect(DETAILS_GUIDE).toContain(`"${field}"`);
    }
  });

  it("holds every valid result of the contract, and gives it back unchanged", () => {
    for (const name of ["nothing-found", "list-with-new-handle", "resolution-with-motivation", "list-with-fulfilment", "list-with-links"]) {
      const contract = validFixture("extraction/extraction-result", name, ExtractionResult);
      const api = contract.nothing_found
        ? { nothing_found: true, entries: [], new_entities: [] }
        : { ...contract, entries: contract.entries.map((e) => ({ ...e, details: JSON.stringify(e.details) })) };
      expect(ApiResult.safeParse(api).success, name).toBe(true);
      expect(ExtractionResult.parse(fromApiForm(api)), name).toEqual(contract);
    }
  });

  it("drops nothing: a list beside nothing_found, details of another kind and text that is no JSON reach the check", () => {
    const listed = { nothing_found: true, entries: [{ kind: "rule", details: "null" }], new_entities: [] };
    expect(fromApiForm(listed)).toEqual({ nothing_found: true, entries: [{ kind: "rule", details: null }], new_entities: [] });
    expect(ExtractionResult.safeParse(fromApiForm(listed)).success).toBe(false);
    const foreign = { nothing_found: false, entries: [{ kind: "note", details: '{"person":"new:1"}' }], new_entities: [] };
    expect(fromApiForm(foreign)).toEqual({ ...foreign, entries: [{ kind: "note", details: { person: "new:1" } }] });
    const broken = { nothing_found: false, entries: [{ kind: "fact", details: '{"subject": ' }], new_entities: [] };
    expect(fromApiForm(broken)).toEqual(broken);
  });

  it("refuses details text that is no JSON with a remedy, and ends as rejected_output after the retry", async () => {
    const pack = validFixture("extraction/context-pack", "first-version", ContextPack);
    const segment = pack.segments[0];
    if (segment === undefined) throw new Error("fixture without segment");
    const valid = JSON.parse(result()) as { entries: Record<string, unknown>[]; new_entities: unknown[] };
    const answer = {
      nothing_found: false,
      entries: [{ ...valid.entries[0], segment: segment.n, quote: segment.text, details: '{"debtor": ' }],
      new_entities: valid.new_entities,
    };
    const prompts: RenderedPrompt[] = [];
    const fetchFn = ((_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { system: { text: string }[]; messages: { content: string }[] };
      prompts.push({ system: body.system[0]?.text ?? "", user: body.messages[0]?.content ?? "" });
      return Promise.resolve(new Response(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(answer) }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 }));
    }) as typeof fetch;
    const probe = new ModelExtractionProbe(anthropicModel({ apiKey: "k", model: "m", fetch: fetchFn, price: { input_usd_per_mtok: 1, output_usd_per_mtok: 1 } }), { jamie: 1000, mail: 1000, chat: 1000, notion: 1000 }, DEFAULT_RELATION_KINDS);
    const outcome = (await probe.extract(pack)).outcome;
    expect(outcome.state).toBe("rejected_output");
    expect(outcome.state === "rejected_output" ? outcome.issues.some((i) => i.includes("entries[0].details")) : false).toBe(true);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.user).toContain("entries[0].details");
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
