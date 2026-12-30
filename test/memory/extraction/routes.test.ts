import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import type { Caller } from "../../../src/auth/scope-check.js";
import type { Right } from "../../../src/db/ops-store.js";
import { HttpJobSource } from "../../../src/extraction/http-jobs.js";
import { ModelRunner } from "../../../src/extraction/runner.js";
import { ExtractionListener } from "../../../src/extraction/listener.js";
import { FakeExtractionModel } from "../../../src/contracts/fakes/index.js";
import type { AppEnv } from "../../../src/http/app.js";
import { toErrorResponse } from "../../../src/http/errors.js";
import { registerExtraction, type ExtractionRouteDeps } from "../../../src/http/routes/extraction.js";
import { jsonLogger } from "../../../src/log.js";
import type { ExtractionModel } from "../../../src/contracts/extraction.js";
import { tombstone } from "../../support/redaction.js";
import { commitment, MODEL, result, seedMeeting, settingsWith, SOURCE, USAGE, world, type World } from "./setup.js";

const worlds: World[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
});

function caller(rights: Right[], scopes = ["acme"]): Caller {
  return {
    channel: "api",
    grant: { id: "service:runner", kind: "service", auth: "bearer", identity: "x", scopes, rights, label: null, active: true, createdAt: "2026-01-01T00:00:00Z", disabledAt: null, expiresAt: null },
    credential: { auth: "bearer", identity: "x" },
  };
}

function app(w: World, who: Caller): Hono<AppEnv> {
  const log = jsonLogger(() => undefined, () => w.now.at);
  const a = new Hono<AppEnv>();
  a.use("*", async (c, next) => {
    c.set("caller", who);
    await next();
  });
  a.onError((error) => toErrorResponse(error, { publicUrl: "https://groundnote.example.org", log }));
  registerExtraction(a, { scopes: w.stores.scopes, log, now: () => w.now.at, extraction: w.service } as unknown as ExtractionRouteDeps);
  return a;
}

function setup(): World {
  const w = world();
  worlds.push(w);
  seedMeeting(w.db);
  new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
  return w;
}

function post(a: Hono<AppEnv>, path: string, body: unknown): Promise<Response> {
  return Promise.resolve(a.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
}

describe("POST /v1/extraction/jobs/claim and /:id/result", () => {
  it("needs the right extract", async () => {
    const w = setup();
    const res = await post(app(w, caller(["read", "propose"])), "/v1/extraction/jobs/claim", { runner: "mini", scopes: ["acme"] });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "channel-not-allowed" });
  });

  it("refuses a scope outside the grant", async () => {
    const w = setup();
    const res = await post(app(w, caller(["extract"])), "/v1/extraction/jobs/claim", { runner: "mini", scopes: ["beta"] });
    expect(res.status).toBe(403);
  });

  it("refuses a result for a job of a scope outside the grant before reading it", async () => {
    const w = setup();
    const res = await post(app(w, caller(["extract"])), "/v1/extraction/jobs/beta-j0001/result", { lease: "x".repeat(32), windows: [{ index: 1, output: "{}" }], usage: USAGE });
    expect(res.status).toBe(403);
  });

  it("answers the contract's error codes", async () => {
    const w = setup();
    const a = app(w, caller(["extract"]));
    const missing = await post(a, "/v1/extraction/jobs/acme-j0042/result", { lease: "x".repeat(32), windows: [{ index: 1, output: "{}" }], usage: USAGE });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: "job-not-found" });
    const bad = await post(a, "/v1/extraction/jobs/not a job/result", {});
    expect(bad.status).toBe(400);
  });

  it("never hands a job of the batch lane to the subscription runner while the scope has batch on (D415)", async () => {
    const w = world(
      settingsWith({
        extraction: { enabled: true, model: MODEL, api_key_env: "GROUNDNOTE_EXTRACTION_KEY" },
        scopes: { acme: { trait_keys: [], extraction_batch: true } },
      }),
    );
    worlds.push(w);
    seedMeeting(w.db);
    const a = app(w, caller(["extract"]));
    // The first claim backfills the stored meeting onto the batch lane and takes nothing of it.
    const first = await post(a, "/v1/extraction/jobs/claim", { runner: "mini", scopes: ["acme"] });
    expect(await first.json()).toMatchObject({ jobs: [] });
    seedMeeting(w.db, "jamie:m2");
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: "jamie:m2", version: 1, extract: true });
    const fresh = (await (await post(a, "/v1/extraction/jobs/claim", { runner: "mini", scopes: ["acme"], limit: 5 })).json()) as { jobs: { job: string }[] };
    expect(fresh.jobs.map((j) => j.job)).toEqual(["acme-j0002"]);
    expect(w.db.prepare("SELECT id, lane, state FROM extraction_job ORDER BY seq").all()).toEqual([
      { id: "acme-j0001", lane: "batch", state: "queued" },
      { id: "acme-j0002", lane: "live", state: "claimed" },
    ]);
  });

  it("serves the external runner end to end through HttpJobSource, logged per scope", async () => {
    const w = setup();
    const a = app(w, caller(["extract"]));
    const fetchFn = ((url: URL, init: RequestInit) => Promise.resolve(a.request(url.pathname, init))) as unknown as typeof fetch;
    const runner = new ModelRunner({
      jobs: new HttpJobSource("https://groundnote.example.org", { kind: "bearer", token: "token" }, fetchFn),
      model: new FakeExtractionModel([result()]),
      scopes: ["acme"],
      name: "mini",
      log: jsonLogger(() => undefined, () => w.now.at),
    });
    expect(await runner.tick(1)).toBe(1);
    expect(w.proposals.proposals).toHaveLength(1);
    const logged = w.db.prepare("SELECT operation, outcome FROM search_log ORDER BY at, rowid").all();
    expect(logged).toEqual([
      { operation: "claim_extraction", outcome: 200 },
      { operation: "deliver_extraction", outcome: 200 },
    ]);
  });

  /*
   * An external runner is updated on its own and reads both answers with strict schemas: a new key fails its claim, or
   * its delivery after the server has booked it (D501).
   */
  it("keeps the count of dropped relations out of the answer, which an older external runner reads strictly", async () => {
    const w = setup();
    const a = app(w, caller(["extract"]));
    const claimed = (await (await post(a, "/v1/extraction/jobs/claim", { runner: "mini", scopes: ["acme"] })).json()) as { jobs: { job: string; lease: string; windows: { pack: object }[] }[] };
    const job = claimed.jobs[0];
    if (job === undefined) throw new Error("no job claimed");
    expect(Object.keys(job.windows[0]?.pack ?? {}).sort()).toEqual(["candidates", "entity_types", "kinds", "participants", "previous", "scope", "segments", "source", "today", "trait_keys", "window"]);
    const output = result([commitment({ relations: [{ kind: "hersteller", name: "Einkauf", ref: null }] })]);
    const res = await post(a, `/v1/extraction/jobs/${job.job}/result`, { lease: job.lease, windows: [{ index: 1, output }], usage: USAGE });
    expect(await res.json()).toEqual({ outcome: { state: "done", entries: 1 }, retry: null });
    expect(JSON.parse(w.db.prepare("SELECT outcome FROM extraction_job").pluck().get() as string)).toEqual({ state: "done", entries: 1, relations_dropped: 1 });
  });

  it("gives the external runner no retry once a rule of its packs was erased before the delivery: one send, the claim free (D473, R4)", async () => {
    const w = world();
    worlds.push(w);
    const candidate = { ref: "rule/acme-0042@1", kind: "rule" as const, statement: "Erfundene Kandidatenregel zur Preisliste.", said_at: "2026-03-01T10:00:00Z" };
    w.entries.candidateList = [candidate];
    seedMeeting(w.db);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
    const a = app(w, caller(["extract"]));
    const fetchFn = ((url: URL, init: RequestInit) => Promise.resolve(a.request(url.pathname, init))) as unknown as typeof fetch;
    const sent: string[] = [];
    const model: ExtractionModel = {
      complete: (prompt) => {
        sent.push(prompt.user);
        // the erasure commits while the runner's call is out; its output is invalid and would earn a retry
        tombstone(w.db, "rule/acme-0042");
        return Promise.resolve({ text: result([commitment({ quote: "das hat so niemand gesagt in diesem Meeting" })]), usage: { input_tokens: 10, output_tokens: 1, cost_usd: 0.001 } });
      },
    };
    const runner = new ModelRunner({ jobs: new HttpJobSource("https://groundnote.example.org", { kind: "bearer", token: "token" }, fetchFn), model, scopes: ["acme"], name: "mini", log: jsonLogger(() => undefined, () => w.now.at) });
    expect(await runner.tick(1)).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(candidate.statement);
    expect(w.db.prepare("SELECT state, attempts, invalid_attempts FROM extraction_job").get()).toEqual({ state: "queued", attempts: 0, invalid_attempts: 0 });
    const [again] = await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 });
    expect(again?.windows.some((x) => x.prompt.user.includes(candidate.statement))).toBe(false);
  });

  it.each([
    ["without the cache split", 200, USAGE],
    ["with the cache split", 200, { ...USAGE, cache_read_input_tokens: 600, cache_creation_input_tokens: 400 }],
    ["with more cached input than input", 400, { ...USAGE, cache_read_input_tokens: 600, cache_creation_input_tokens: 401 }],
  ])("answers a result %s with %i", async (_name, status, usage) => {
    const w = setup();
    const a = app(w, caller(["extract"]));
    const claimed = (await (await post(a, "/v1/extraction/jobs/claim", { runner: "mini", scopes: ["acme"] })).json()) as { jobs: { job: string; lease: string }[] };
    const job = claimed.jobs[0];
    if (job === undefined) throw new Error("no job claimed");
    const res = await post(a, `/v1/extraction/jobs/${job.job}/result`, { lease: job.lease, windows: [{ index: 1, output: result() }], usage });
    expect(res.status).toBe(status);
  });
});
