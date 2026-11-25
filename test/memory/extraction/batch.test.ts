import { afterEach, describe, expect, it } from "vitest";
import { BATCH_PRICE_FACTOR, listCostUsd, priceOf, reservationsUsd } from "../../../src/config/memory/index.js";
import type { Db } from "../../../src/db/connection.js";
import { readSourceVersion } from "../../../src/domain/source-read.js";
import { ANTHROPIC_BATCHES_URL, anthropicBatchClient } from "../../../src/extraction/anthropic-batch.js";
import { BatchRunner, batchHealth } from "../../../src/extraction/batch.js";
import { inputFactorOf, claimNeed, neededWithRetry } from "../../../src/extraction/estimate.js";
import { backfill, batchReservedUsd, requeueSecretRejected, reservationOf } from "../../../src/extraction/jobs.js";
import { segmentsOf } from "../../../src/extraction/segments.js";
import { ExtractionListener } from "../../../src/extraction/listener.js";
import { profileHash } from "../../../src/contracts/extraction.js";
import { currentProfileHash, profileOf, type ExtractionSettings } from "../../../src/extraction/profile.js";
import { ExtractionService } from "../../../src/extraction/service.js";
import { jsonLogger } from "../../../src/log.js";
import { insert } from "../../support/db.js";
import { tombstone } from "../../support/redaction.js";
import { commitment, MODEL, result, seedMeeting, settingsWith, USAGE, world, type World } from "./setup.js";

// D415, third step: the batch runner submits the batch lane, collects, delivers through `deliver` and deletes.
const PRICE = { input_usd_per_mtok: 3, output_usd_per_mtok: 15 };
const API_USAGE = { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const BATCH_COST = listCostUsd(API_USAGE, priceOf({ model: MODEL, price: PRICE }), "batch");
const M2 = "jamie:m2";

function batchSettings({
  on = true,
  providers = ["anthropic"],
  budget,
  runner = "internal",
  model = MODEL,
}: { on?: boolean; providers?: string[]; budget?: number; runner?: "internal" | "external"; model?: string } = {}): ExtractionSettings {
  return settingsWith(
    {
      extraction: { enabled: true, model, runner, api_key_env: "GROUNDNOTE_EXTRACTION_KEY", price: PRICE },
      scopes: { acme: { trait_keys: ["contact.preferred_channel"], extraction_batch: on, ...(budget === undefined ? {} : { budgets: { extraction_usd_month: budget } }) } },
    },
    providers,
  );
}

const message = (text: string): unknown => ({ id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn", usage: API_USAGE });
const succeeded = (text = result()): unknown => ({ type: "succeeded", message: message(text) });

interface FakeBatch {
  requests: { custom_id: string; params: { messages: { content: string }[] } }[];
  status: "in_progress" | "canceling" | "ended";
  canceled: boolean;
  deleted: boolean;
  created_at: string;
}

/** Times as the provider writes them: RFC 3339 with an offset and microseconds, never with `Z` (paid probe, 2026-11-10). */
const EXPIRES_AT = "2026-03-13T12:00:00.123456+00:00";
const ENDED_AT = "2026-03-12T13:00:00.654321+00:00";
const providerTime = (d: Date): string => d.toISOString().replace("Z", "123+00:00");

const counts = (b: FakeBatch): Record<string, number> => ({ processing: b.status === "ended" ? 0 : b.requests.length, succeeded: b.status === "ended" ? b.requests.length : 0, errored: 0, canceled: 0, expired: 0 });

/** The Message Batches API in memory: answers by method and path, records every call; nothing leaves the process. */
class FakeApi {
  readonly calls: string[] = [];
  readonly batches = new Map<string, FakeBatch>();
  answer: (customId: string, round: number) => unknown = () => succeeded();
  /** A paid line without `custom_id`, as R10 must book. */
  strayLine = false;
  deleteFailures = 0;
  /** The batch is made, but the answer never arrives. */
  lostAnswer = false;
  /** No batch is made and no answer arrives. */
  noAnswer = false;
  /** The submit is answered with this HTTP status and makes no batch. */
  submitStatus: number | null = null;
  /** A cancel is refused with this HTTP status. */
  cancelStatus: number | null = null;
  resultsFailures = 0;
  /** List calls answered with a 500 before the list works again. */
  listFailures = 0;
  /** The status a failing list call answers. */
  listFailStatus = 500;
  /** State calls of a batch answered with a 529 (overloaded) before they work again, a pure transport outage. */
  statusFailures = 0;
  /** Every call is answered with a 529, as during an outage of the provider or the network. */
  outage = false;
  /** Batches whose results answer 404, as one deleted between list and read. */
  readonly goneResults = new Set<string>();
  /** Runs after the provider made the batch, before it answers. */
  onSubmit: (() => void) | null = null;

  constructor(private readonly clock: () => Date) {}

  readonly fetch = ((url: string, init: RequestInit) => Promise.resolve(this.route(url, init))) as typeof fetch;

  end(): void {
    for (const b of this.batches.values()) b.status = "ended";
  }

  count(call: string): number {
    return this.calls.filter((c) => c === call).length;
  }

  private status(id: string, b: FakeBatch): Response {
    return Response.json({ id, processing_status: b.status, created_at: b.created_at, request_counts: counts(b), expires_at: EXPIRES_AT, ended_at: b.status === "ended" ? ENDED_AT : null });
  }

  private route(url: string, init: RequestInit): Response {
    const method = init.method ?? "GET";
    const [, id, action] = url.slice(ANTHROPIC_BATCHES_URL.length).split("/");
    this.calls.push(`${method} ${action ?? (id === undefined ? "batches" : "batch")}`);
    if (this.outage) return new Response("{}", { status: 529 });
    if (id === undefined && method === "GET") {
      if (this.listFailures > 0) {
        this.listFailures -= 1;
        return new Response("{}", { status: this.listFailStatus });
      }
      const live = [...this.batches].filter(([, b]) => !b.deleted).reverse();
      const data = live.map(([bid, b]) => ({ id: bid, processing_status: b.status, created_at: b.created_at, request_counts: counts(b), expires_at: EXPIRES_AT, ended_at: null }));
      return Response.json({ data, has_more: false, last_id: data.at(-1)?.id ?? null });
    }
    if (id === undefined) {
      if (this.noAnswer) throw new TypeError("fetch failed");
      if (this.submitStatus !== null) return new Response("{}", { status: this.submitStatus });
      const body = JSON.parse(init.body as string) as { requests: FakeBatch["requests"] };
      const made = `msgbatch_${String(this.batches.size + 1)}`;
      this.batches.set(made, { requests: body.requests, status: "in_progress", canceled: false, deleted: false, created_at: providerTime(this.clock()) });
      this.onSubmit?.();
      if (this.lostAnswer) throw new TypeError("fetch failed");
      return Response.json({ id: made, expires_at: EXPIRES_AT });
    }
    const b = this.batches.get(id);
    if (b === undefined || b.deleted) return new Response("{}", { status: 404 });
    if (method === "DELETE") {
      if (this.deleteFailures > 0) {
        this.deleteFailures -= 1;
        return new Response("{}", { status: 500 });
      }
      b.deleted = true;
      return Response.json({ id, type: "message_batch_deleted" });
    }
    if (action === "cancel") {
      if (this.cancelStatus !== null) return new Response("{}", { status: this.cancelStatus });
      b.canceled = true;
      b.status = "ended";
      return this.status(id, b);
    }
    if (action === undefined && this.statusFailures > 0) {
      this.statusFailures -= 1;
      return new Response("{}", { status: 529 });
    }
    if (action !== "results") return this.status(id, b);
    if (this.goneResults.has(id)) return new Response("{}", { status: 404 });
    if (this.resultsFailures > 0) {
      this.resultsFailures -= 1;
      return new Response("{}", { status: 500 });
    }
    const round = [...this.batches.keys()].indexOf(id) + 1;
    const lines = b.requests.map((r) => JSON.stringify({ custom_id: r.custom_id, result: b.canceled ? { type: "canceled" } : this.answer(r.custom_id, round) }));
    if (this.strayLine) lines.push(JSON.stringify({ result: succeeded() }));
    return new Response(lines.join("\n") + "\n");
  }
}

let w: World;
afterEach(() => {
  w.close();
});

function serviceOf(settings: ExtractionSettings): ExtractionService {
  const log = jsonLogger((line) => w.logs.push(line), () => w.now.at);
  return new ExtractionService({ settings, scopes: w.stores.scopes, identity: w.identity, proposals: w.proposals, entries: w.entries, log, now: () => w.now.at });
}

function runnerOf(api: FakeApi, settings = w.settings, service = w.service): BatchRunner {
  const client = anthropicBatchClient({ apiKey: "test-key", model: MODEL, fetch: api.fetch, price: priceOf({ model: MODEL, price: PRICE }) });
  const log = jsonLogger((line) => w.logs.push(line), () => w.now.at);
  return new BatchRunner({ service, client, scopes: w.stores.scopes, settings, log, now: () => w.now.at });
}

function setup(settings = batchSettings(), meetings: string[] = ["jamie:m1"]): FakeApi {
  w = world(settings);
  for (const id of meetings) seedMeeting(w.db, id);
  return new FakeApi(() => w.now.at);
}

const jobOf = (db: Db, source = "jamie:m1"): Record<string, unknown> =>
  db
    .prepare("SELECT state, lane, batch_id, attempts, invalid_attempts, remedy IS NOT NULL AS remedy, json_extract(outcome, '$.state') AS outcome FROM extraction_job WHERE source_id = ?")
    .get(source) as Record<string, unknown>;
const batchRow = (db: Db): Record<string, unknown> | undefined => db.prepare("SELECT provider_id, state, requests, reserved_usd FROM extraction_batch ORDER BY submitted_at DESC, rowid DESC").get() as Record<string, unknown> | undefined;
const usageOf = (db: Db, source = "jamie:m1"): { n: number; usd: number } =>
  db.prepare("SELECT count(*) AS n, coalesce(sum(cost_usd), 0) AS usd FROM extraction_usage WHERE job_id = (SELECT id FROM extraction_job WHERE source_id = ?)").get(source) as { n: number; usd: number };
/** What the first batch reserved: a batch given up unread books it whole. */
const reservedOf = (db: Db): number => db.prepare("SELECT reserved_usd FROM extraction_batch ORDER BY submitted_at, rowid LIMIT 1").pluck().get() as number;
const needOf = (source: string): number => w.db.prepare("SELECT need_tokens FROM extraction_job WHERE source_id = ?").pluck().get(source) as number;

/** What the job of a meeting reserves at the batch price (D436): `need`, else its need measured from the text as the claim does. */
function batchReservationOf(source: string, need?: number): number {
  const version = readSourceVersion(w.db, source, 1);
  if (version === undefined) throw new Error("source expected");
  const reserveUsd = reservationsUsd(w.settings.memory.extraction);
  if (reserveUsd === undefined) throw new Error("a model with a price expected");
  const limits = w.settings.memory.extraction.max_tokens_per_job;
  return reservationOf({ reserveUsd, limits }, "jamie", need ?? neededWithRetry(claimNeed(segmentsOf(version), inputFactorOf(w.settings.memory.extraction.runner, "batch")))) * BATCH_PRICE_FACTOR;
}
const later = (minutes: number): void => {
  w.now.at = new Date(w.now.at.getTime() + minutes * 60_000);
};

describe("an erasure between the batch's claim and its POST (D473)", () => {
  /** The service, but `target` gets its tombstone after the claim built the prompts and before the POST. */
  function erasingAfterClaim(target: string): Pick<ExtractionService, "claimBatch" | "deliver" | "withdrawnBeforeSend"> {
    const service = w.service;
    return {
      claimBatch: async (scope, runner, limit) => {
        const claimed = await service.claimBatch(scope, runner, limit);
        tombstone(w.db, target);
        return claimed;
      },
      deliver: (job, request) => service.deliver(job, request),
      withdrawnBeforeSend: (job, usage) => service.withdrawnBeforeSend(job, usage),
    };
  }

  const runnerWith = (api: FakeApi, service: Pick<ExtractionService, "claimBatch" | "deliver" | "withdrawnBeforeSend">): BatchRunner =>
    new BatchRunner({ service, client: anthropicBatchClient({ apiKey: "test-key", model: MODEL, fetch: api.fetch, price: priceOf({ model: MODEL, price: PRICE }) }), scopes: w.stores.scopes, settings: w.settings, log: jsonLogger((line) => w.logs.push(line), () => w.now.at), now: () => w.now.at });

  it("a candidate rule erased after the claim: nothing is uploaded, the job is released unbooked, and a new claim builds it without the rule", async () => {
    const api = setup();
    const candidate = { ref: "rule/acme-0001@1", kind: "rule" as const, statement: "Erfundene Kandidatenregel zu den Ösen.", said_at: "2026-03-01T10:00:00Z" };
    // a read port that still returns the rule after its erasure: the claim leaves it out itself
    w.entries.candidates = () => Promise.resolve([candidate]);
    await runnerWith(api, erasingAfterClaim("rule/acme-0001")).tick();
    expect(api.count("POST batches")).toBe(0);
    expect(jobOf(w.db)).toMatchObject({ state: "queued", lane: "batch", attempts: 0, outcome: null });
    expect(usageOf(w.db).n).toBe(0);
    // the next claim is built without the rule and goes up instead of being released again
    await runnerWith(api, w.service).tick();
    expect(api.count("POST batches")).toBe(1);
    expect(JSON.stringify([...api.batches.values()].map((b) => b.requests))).not.toContain(candidate.statement);
    expect(jobOf(w.db)).toMatchObject({ state: "batched", lane: "batch", attempts: 0 });
  });

  it("takes the erased job out before the upload: it ends skipped(source-redacted) unbooked, the other goes", async () => {
    const api = setup(batchSettings(), ["jamie:m1", M2]);
    await new BatchRunner({ service: erasingAfterClaim("source/jamie:m1"), client: anthropicBatchClient({ apiKey: "test-key", model: MODEL, fetch: api.fetch, price: priceOf({ model: MODEL, price: PRICE }) }), scopes: w.stores.scopes, settings: w.settings, log: jsonLogger((line) => w.logs.push(line), () => w.now.at), now: () => w.now.at }).tick();
    const [batch] = [...api.batches.values()];
    const m1 = w.db.prepare("SELECT id FROM extraction_job WHERE source_id = 'jamie:m1'").pluck().get() as string;
    expect(batch?.requests.some((r) => r.custom_id.includes(m1))).toBe(false);
    expect(batch?.requests.length).toBeGreaterThan(0);
    expect(jobOf(w.db)).toMatchObject({ state: "skipped", batch_id: null, outcome: "skipped" });
    expect(usageOf(w.db).n).toBe(0);
    expect(jobOf(w.db, M2)).toMatchObject({ state: "batched", lane: "batch" });
  });

  it("sends nothing when every job of the batch was erased", async () => {
    const api = setup();
    await new BatchRunner({ service: erasingAfterClaim("source/jamie:m1"), client: anthropicBatchClient({ apiKey: "test-key", model: MODEL, fetch: api.fetch, price: priceOf({ model: MODEL, price: PRICE }) }), scopes: w.stores.scopes, settings: w.settings, log: jsonLogger((line) => w.logs.push(line), () => w.now.at), now: () => w.now.at }).tick();
    expect(api.count("POST batches")).toBe(0);
    expect(batchRow(w.db)).toBeUndefined();
    expect(jobOf(w.db)).toMatchObject({ state: "skipped", outcome: "skipped" });
  });
});

describe("the batch runner (D415)", () => {
  it("measures and grants the batch lane at the API's input factor 1, also while the subscription runner serves the live lane (D450, review R3)", async () => {
    const claimedWith = async (runner: "internal" | "external") => {
      setup(batchSettings({ runner }));
      const [job] = await w.service.claimBatch("acme", "batch", 1);
      return { factor: job?.charge.input_factor, max_tokens: job?.max_tokens, need: needOf("jamie:m1") };
    };
    const internal = await claimedWith("internal");
    w.close();
    expect(await claimedWith("external")).toEqual(internal);
    expect(internal.factor).toBe(1);
  });

  it("submits the batch lane, collects once ended, delivers through deliver, books at the batch price and deletes", async () => {
    const api = setup();
    const runner = runnerOf(api);
    await runner.tick();
    expect(jobOf(w.db)).toMatchObject({ state: "batched", lane: "batch" });
    expect(batchRow(w.db)).toMatchObject({ provider_id: "msgbatch_1", state: "in_progress", requests: 1 });
    await runner.tick();
    expect(api.count("GET results")).toBe(0);
    api.end();
    await runner.tick();
    expect(jobOf(w.db)).toMatchObject({ state: "done", batch_id: null });
    expect(w.proposals.proposals).toHaveLength(1);
    expect(usageOf(w.db).usd).toBeCloseTo(BATCH_COST, 10);
    expect(api.calls.slice(-2)).toEqual(["GET results", "DELETE batch"]);
    expect(batchRow(w.db)).toMatchObject({ state: "deleted" });
    expect(w.logs.join("\n")).not.toContain("Preisliste");
  });

  it("stores the provider's offset times as UTC with Z, so a batch goes from submit through ended and collect to the DELETE", async () => {
    const api = setup();
    const runner = runnerOf(api);
    await runner.tick();
    const times = (): unknown => w.db.prepare("SELECT state, expires_at, ended_at FROM extraction_batch").get();
    expect(times()).toEqual({ state: "in_progress", expires_at: "2026-03-13T12:00:00.123Z", ended_at: null });
    api.end();
    await runner.tick();
    expect(times()).toEqual({ state: "deleted", expires_at: "2026-03-13T12:00:00.123Z", ended_at: "2026-03-12T13:00:00.654Z" });
    expect(jobOf(w.db)).toMatchObject({ state: "done", batch_id: null });
    expect(api.calls).toEqual(["POST batches", "GET batch", "GET results", "DELETE batch"]);
    expect(w.logs.join("\n")).not.toContain("SqliteError");
  });

  it("counts a failing step in the batch row with the database code, never the message, and sets the count back once a step holds", async () => {
    const api = setup();
    const runner = runnerOf(api);
    await runner.tick();
    // The write of the ended state fails as the CHECK did in the paid probe; the message carries a value that must not leak.
    w.db.exec("CREATE TRIGGER fail_end BEFORE UPDATE OF state ON extraction_batch WHEN NEW.state = 'ended' BEGIN SELECT RAISE(ABORT, 'value 2026-03-12T13:00:00+00:00'); END");
    api.end();
    await runner.tick();
    await runner.tick();
    const failing = (): unknown => w.db.prepare("SELECT state, failures, last_error FROM extraction_batch").get();
    expect(failing()).toEqual({ state: "in_progress", failures: 2, last_error: "SqliteError:SQLITE_CONSTRAINT_TRIGGER" });
    expect(batchHealth(w.db, w.now.at).failing).toEqual([{ id: expect.stringMatching(/^b[0-9a-f]{16}$/) as unknown, failures: 2, last_error: "SqliteError:SQLITE_CONSTRAINT_TRIGGER" }]);
    const logged = w.logs.filter((l) => l.includes("extraction-batch-call-failed"));
    expect(logged).toHaveLength(2);
    expect(logged[1]).toContain('"code":"SQLITE_CONSTRAINT_TRIGGER"');
    expect(w.logs.join("\n")).not.toContain("2026-03-12T13:00:00+00:00");
    w.db.exec("DROP TRIGGER fail_end");
    await runner.tick();
    expect(failing()).toEqual({ state: "deleted", failures: 0, last_error: null });
    expect(jobOf(w.db)).toMatchObject({ state: "done" });
  });

  it("gives a batch up when its step fails once more after 60 in a row: deletes it at the provider first, books its reservation, queues its job on the live lane, which then delivers", async () => {
    const api = setup();
    const runner = runnerOf(api);
    await runner.tick();
    w.db.exec("CREATE TRIGGER fail_end BEFORE UPDATE OF state ON extraction_batch WHEN NEW.state = 'ended' BEGIN SELECT RAISE(ABORT, 'stuck'); END");
    api.end();
    for (let i = 0; i < 60; i += 1) await runner.tick();
    expect(w.db.prepare("SELECT state, failures FROM extraction_batch").get()).toEqual({ state: "in_progress", failures: 60 });
    expect(api.count("DELETE batch")).toBe(0);
    await runner.tick();
    expect(api.calls.slice(-3)).toEqual(["GET batch", "POST cancel", "DELETE batch"]);
    expect(api.count("GET results")).toBe(0);
    expect(w.db.prepare("SELECT state FROM extraction_batch").pluck().get()).toBe("deleted");
    expect(jobOf(w.db)).toMatchObject({ state: "queued", lane: "live", batch_id: null, attempts: 0 });
    expect(usageOf(w.db).usd).toBe(reservedOf(w.db));
    expect(w.logs.some((l) => l.includes("extraction-batch-given-up") && l.includes("SqliteError:SQLITE_CONSTRAINT_TRIGGER"))).toBe(true);
    // A later run of the single claim extracts the source after all.
    const [job] = await w.service.claim({ runner: "internal", scopes: ["acme"], limit: 5 });
    if (job === undefined) throw new Error("the job was not queued again");
    expect(job.job).toBe("acme-j0001");
    const answer = await w.service.deliver(job.job, { lease: job.lease, windows: job.windows.map((win) => ({ index: win.pack.window.index, output: result() })), usage: USAGE });
    expect(answer.ok).toBe(true);
    expect(jobOf(w.db)).toMatchObject({ state: "done" });
    expect(w.proposals.proposals).toHaveLength(1);
  });

  it("deletes at the provider even when the local give-up fails, and the next tick ends the row lost so its job runs again", async () => {
    const api = setup();
    const runner = runnerOf(api);
    await runner.tick();
    w.db.exec("CREATE TRIGGER fail_end BEFORE UPDATE OF state ON extraction_batch WHEN NEW.state = 'ended' BEGIN SELECT RAISE(ABORT, 'stuck'); END");
    api.end();
    for (let i = 0; i < 60; i += 1) await runner.tick();
    // Every state write of the give-up fails as the step did: the DELETE at the provider still holds, and the failure is counted once.
    w.db.exec("CREATE TRIGGER fail_all BEFORE UPDATE OF state ON extraction_batch BEGIN SELECT RAISE(ABORT, 'stuck'); END");
    await runner.tick();
    expect(api.count("DELETE batch")).toBe(1);
    expect([...api.batches.values()][0]?.deleted).toBe(true);
    expect(jobOf(w.db)).toMatchObject({ state: "batched" });
    expect(w.logs.some((l) => l.includes("extraction-batch-give-up-failed"))).toBe(true);
    expect(w.db.prepare("SELECT failures FROM extraction_batch").pluck().get()).toBe(61);
    w.db.exec("DROP TRIGGER fail_all");
    w.db.exec("DROP TRIGGER fail_end");
    await runner.tick();
    // The provider no longer knows the batch: the row is lost, its reservation booked, its job in the next batch.
    expect(w.db.prepare("SELECT state FROM extraction_batch WHERE provider_id = 'msgbatch_1'").pluck().get()).toBe("lost");
    expect(usageOf(w.db).usd).toBe(reservedOf(w.db));
    expect(jobOf(w.db)).toMatchObject({ state: "batched", attempts: 0 });
    api.end();
    await runner.tick();
    expect(jobOf(w.db)).toMatchObject({ state: "done" });
  });

  it("tries the step first after a transport outage of 70 ticks and collects a healthy batch normally, never deleting it unread", async () => {
    const api = setup();
    const runner = runnerOf(api);
    await runner.tick();
    api.outage = true;
    for (let i = 0; i < 70; i += 1) await runner.tick();
    expect(w.db.prepare("SELECT state, failures FROM extraction_batch").get()).toEqual({ state: "in_progress", failures: 70 });
    api.outage = false;
    api.end();
    const before = api.calls.length;
    await runner.tick();
    expect(api.calls.slice(before)).toEqual(["GET batch", "GET results", "DELETE batch"]);
    expect(jobOf(w.db)).toMatchObject({ state: "done" });
    expect(w.proposals.proposals).toHaveLength(1);
  });

  it("tries the step again after 60 transport failures in a row and collects a healthy batch normally, never deleting it unread", async () => {
    const api = setup();
    const runner = runnerOf(api);
    await runner.tick();
    api.statusFailures = 60;
    for (let i = 0; i < 60; i += 1) await runner.tick();
    expect(w.db.prepare("SELECT state, failures, last_error FROM extraction_batch").get()).toEqual({ state: "in_progress", failures: 60, last_error: "batch call failed: http 529" });
    api.end();
    await runner.tick();
    expect(api.calls.filter((c) => c !== "GET batch")).toEqual(["POST batches", "GET results", "DELETE batch"]);
    expect(jobOf(w.db)).toMatchObject({ state: "done" });
    expect(w.db.prepare("SELECT state, failures FROM extraction_batch").get()).toEqual({ state: "deleted", failures: 0 });
  });

  it("counts a 404 of the search for a row without a provider id as a failed step instead of losing the row", async () => {
    const api = setup();
    api.lostAnswer = true;
    const runner = runnerOf(api);
    await runner.tick();
    api.lostAnswer = false;
    api.listFailures = 1;
    api.listFailStatus = 404;
    api.end();
    later(11);
    await runner.tick();
    expect(w.db.prepare("SELECT provider_id, state, failures FROM extraction_batch").get()).toEqual({ provider_id: null, state: "submitting", failures: 1 });
    await runner.tick();
    expect(w.db.prepare("SELECT provider_id, state, failures FROM extraction_batch").get()).toEqual({ provider_id: "msgbatch_1", state: "in_progress", failures: 0 });
  });

  it("counts a failure of the bookkeeping in its row instead of stopping the tick", async () => {
    const api = setup();
    const runner = runnerOf(api);
    await runner.tick();
    w.db.exec("CREATE TRIGGER fail_lost BEFORE UPDATE OF state ON extraction_batch WHEN NEW.state = 'lost' BEGIN SELECT RAISE(ABORT, 'stuck'); END");
    api.batches.clear();
    await runner.tick();
    expect(w.db.prepare("SELECT state, failures, last_error FROM extraction_batch").get()).toEqual({ state: "in_progress", failures: 1, last_error: "SqliteError:SQLITE_CONSTRAINT_TRIGGER" });
    expect(w.logs.some((l) => l.includes("extraction-batch-failed"))).toBe(false);
  });

  it("never gives up a row without a provider id on failed searches: it counts them, keeps searching and takes the batch over once the list works", async () => {
    const api = setup();
    api.lostAnswer = true;
    const runner = runnerOf(api);
    await runner.tick();
    api.lostAnswer = false;
    api.listFailures = 70;
    api.end();
    later(11);
    for (let i = 0; i < 65; i += 1) await runner.tick();
    expect(w.db.prepare("SELECT provider_id, state, failures FROM extraction_batch").get()).toEqual({ provider_id: null, state: "submitting", failures: 65 });
    expect(batchHealth(w.db, w.now.at).failing[0]?.failures).toBe(65);
    expect(api.count("DELETE batch")).toBe(0);
    api.listFailures = 0;
    await runner.tick();
    expect(w.db.prepare("SELECT provider_id, state, failures FROM extraction_batch").get()).toEqual({ provider_id: "msgbatch_1", state: "in_progress", failures: 0 });
    await runner.tick();
    expect(jobOf(w.db)).toMatchObject({ state: "done" });
    expect(api.count("DELETE batch")).toBe(1);
  });

  it("names the links a batch delivery's proposals dropped in the done outcome, as the single claim does (D416)", async () => {
    const api = setup();
    const propose = w.proposals.propose.bind(w.proposals);
    w.proposals.propose = async (proposal) => {
      const answer = await propose(proposal);
      return answer.outcome === "created" || answer.outcome === "waiting" ? { ...answer, links_dropped: 2 } : answer;
    };
    const runner = runnerOf(api);
    await runner.tick();
    api.end();
    await runner.tick();
    expect(JSON.parse(w.db.prepare("SELECT outcome FROM extraction_job").pluck().get() as string)).toEqual({ state: "done", entries: 1, links_dropped: 2 });
  });

  it("gives a batch up whose submit never answered and that the provider does not list, books its reservation and counts its jobs a failure", async () => {
    const api = setup();
    api.noAnswer = true;
    const runner = runnerOf(api);
    await runner.tick();
    expect(batchRow(w.db)).toMatchObject({ provider_id: null, state: "submitting" });
    expect(jobOf(w.db)).toMatchObject({ state: "batched" });
    later(5);
    await runner.tick();
    expect(jobOf(w.db)).toMatchObject({ state: "batched" });
    later(6);
    await runner.tick();
    expect(jobOf(w.db)).toMatchObject({ state: "retry_wait", attempts: 1, batch_id: null });
    expect(batchRow(w.db)).toMatchObject({ state: "lost" });
    expect(usageOf(w.db).usd).toBe(reservedOf(w.db));
  });

  it("finds the batch of a lost submit answer by its custom_ids once it has ended, takes it over and delivers", async () => {
    const api = setup();
    api.lostAnswer = true;
    const runner = runnerOf(api);
    await runner.tick();
    api.lostAnswer = false;
    later(11);
    await runner.tick();
    expect(batchRow(w.db)).toMatchObject({ provider_id: null, state: "submitting" });
    api.end();
    await runner.tick();
    expect(batchRow(w.db)).toMatchObject({ provider_id: "msgbatch_1", state: "in_progress" });
    await runner.tick();
    expect(jobOf(w.db)).toMatchObject({ state: "done" });
    expect(api.count("DELETE batch")).toBe(1);
  });

  it("skips a candidate that is gone while it is read, and a foreign one by its request count unread, and finds its own", async () => {
    const api = setup(batchSettings(), ["jamie:m1", M2]);
    api.lostAnswer = true;
    const runner = runnerOf(api);
    await runner.tick();
    api.lostAnswer = false;
    const own = [...api.batches.values()][0];
    if (own === undefined) throw new Error("no batch");
    // Two foreign batches of the same account in the window: one of two requests that vanishes, one of three.
    const at = own.created_at;
    api.batches.set("msgbatch_gone", { requests: own.requests.slice(), status: "ended", canceled: false, deleted: false, created_at: at });
    api.batches.set("msgbatch_three", { requests: [...own.requests, ...own.requests.slice(0, 1)], status: "ended", canceled: false, deleted: false, created_at: at });
    api.goneResults.add("msgbatch_gone");
    api.end();
    later(11);
    await runner.tick();
    expect(batchRow(w.db)).toMatchObject({ provider_id: "msgbatch_1", state: "in_progress" });
    expect(api.calls.filter((c) => c === "GET results")).toHaveLength(2);
  });

  it("counts a 5xx of the submit as no answer and only a 4xx as a refusal", async () => {
    const api = setup();
    api.submitStatus = 500;
    await runnerOf(api).tick();
    expect(batchRow(w.db)).toMatchObject({ provider_id: null, state: "submitting" });
    expect(jobOf(w.db)).toMatchObject({ state: "batched" });
    const refused = setup();
    refused.submitStatus = 400;
    await runnerOf(refused).tick();
    expect(batchRow(w.db)).toBeUndefined();
    expect(jobOf(w.db)).toMatchObject({ state: "retry_wait", attempts: 1 });
  });

  it("cancels and deletes a batch whose submit answered after its row was given up", async () => {
    const api = setup();
    api.onSubmit = () => {
      w.db.prepare("UPDATE extraction_job SET state = 'queued', batch_id = NULL").run();
      w.db.prepare("UPDATE extraction_batch SET state = 'lost'").run();
    };
    const runner = runnerOf(api);
    await runner.tick();
    expect(batchRow(w.db)).toMatchObject({ provider_id: "msgbatch_1", state: "canceling" });
    api.onSubmit = null;
    await runner.tick();
    expect(api.calls.slice(0, 4)).toEqual(["POST batches", "GET batch", "POST cancel", "DELETE batch"]);
    expect(w.db.prepare("SELECT state FROM extraction_batch WHERE provider_id = 'msgbatch_1'").pluck().get()).toBe("deleted");
  });

  it("books the whole reservation of a batch deleted unread after three failed reads", async () => {
    const api = setup();
    api.resultsFailures = 3;
    const runner = runnerOf(api);
    await runner.tick();
    api.end();
    for (let i = 0; i < 3; i += 1) await runner.tick();
    expect(usageOf(w.db).usd).toBe(reservedOf(w.db));
    expect(jobOf(w.db)).toMatchObject({ state: "retry_wait", attempts: 1 });
    expect(api.count("DELETE batch")).toBe(1);
  });

  it("books the paid usage of a delivery the service refuses and lets the job count a failure instead of holding its lease", async () => {
    const api = setup();
    const refusing = { claimBatch: w.service.claimBatch.bind(w.service), withdrawnBeforeSend: w.service.withdrawnBeforeSend.bind(w.service), deliver: () => Promise.resolve({ ok: false as const, error: "windows-incomplete" as const }) };
    const runner = runnerOf(api, w.settings, refusing as unknown as ExtractionService);
    await runner.tick();
    api.end();
    await runner.tick();
    expect(usageOf(w.db).usd).toBeCloseTo(BATCH_COST, 10);
    expect(jobOf(w.db)).toMatchObject({ state: "retry_wait", attempts: 1 });
  });

  it("asks the state before a cancel: an ended batch is collected, a refused cancel waits for the next tick", async () => {
    const api = setup();
    await runnerOf(api).tick();
    const off = batchSettings({ on: false });
    api.cancelStatus = 409;
    await runnerOf(api, off, serviceOf(off)).tick();
    expect(api.count("POST cancel")).toBe(1);
    expect(jobOf(w.db)).toMatchObject({ state: "batched" });
    api.end();
    await runnerOf(api, off, serviceOf(off)).tick();
    expect(api.count("POST cancel")).toBe(1);
    expect(jobOf(w.db)).toMatchObject({ state: "done" });
    expect(api.count("DELETE batch")).toBe(1);
  });

  it("resumes an open batch from the database after a restart", async () => {
    const api = setup();
    await runnerOf(api).tick();
    api.end();
    const service = serviceOf(w.settings);
    await runnerOf(api, w.settings, service).tick();
    expect(jobOf(w.db)).toMatchObject({ state: "done" });
    expect(api.count("DELETE batch")).toBe(1);
  });

  it("delivers the jobs that succeeded, counts a failure for the others and books the usage of a line without id", async () => {
    const api = setup(batchSettings(), ["jamie:m1", M2]);
    api.answer = (id) => (id.endsWith("_j0002_w1") ? { type: "errored", error: { type: "error", error: { type: "overloaded_error", message: "x" } } } : succeeded());
    api.strayLine = true;
    const runner = runnerOf(api);
    await runner.tick();
    api.end();
    await runner.tick();
    expect(jobOf(w.db)).toMatchObject({ state: "done" });
    expect(jobOf(w.db, M2)).toMatchObject({ state: "retry_wait", attempts: 1, lane: "batch", batch_id: null });
    expect(usageOf(w.db).n).toBe(2);
    expect(usageOf(w.db).usd).toBeCloseTo(2 * BATCH_COST, 10);
    expect(usageOf(w.db, M2).n).toBe(0);
  });

  it("runs no correction once a rule of the packs was erased while the batch ran: the claim is released, logged as info, never as a refusal (D473)", async () => {
    const api = setup();
    const candidate = { ref: "rule/acme-0042@1", kind: "rule" as const, statement: "Erfundene Kandidatenregel zur Preisliste.", said_at: "2026-03-01T10:00:00Z" };
    w.entries.candidateList = [candidate];
    api.answer = (_id, round) => (round === 1 ? succeeded(result([commitment({ segment: 99 })])) : succeeded());
    const runner = runnerOf(api);
    await runner.tick();
    expect(JSON.stringify(api.batches.get("msgbatch_1")?.requests)).toContain(candidate.statement);
    tombstone(w.db, "rule/acme-0042");
    api.end();
    await runner.tick();
    expect(jobOf(w.db)).toMatchObject({ invalid_attempts: 0, remedy: 0, attempts: 0 });
    expect(w.logs.filter((l) => l.includes("extraction-batch-deliver-refused"))).toEqual([]);
    expect(w.logs.filter((l) => l.includes("extraction-deliver-withdrawn") && l.includes('"level":"info"'))).toHaveLength(1);
    const later = [...api.batches.values()].slice(1).map((b) => JSON.stringify(b.requests));
    expect(later.some((r) => r.includes(candidate.statement))).toBe(false);
  });

  it("runs the correction in the next batch round with the remedy kept on the job", async () => {
    const api = setup();
    api.answer = (_id, round) => (round === 1 ? succeeded(result([commitment({ segment: 99 })])) : succeeded());
    const runner = runnerOf(api);
    await runner.tick();
    api.end();
    await runner.tick();
    expect(jobOf(w.db)).toMatchObject({ state: "batched", invalid_attempts: 1, remedy: 1, lane: "batch" });
    const second = api.batches.get("msgbatch_2");
    const remedy = w.db.prepare("SELECT remedy FROM extraction_job").pluck().get() as string;
    expect(second?.requests[0]?.params.messages[0]?.content).toContain(remedy.slice(0, 40));
    api.end();
    await runner.tick();
    expect(jobOf(w.db)).toMatchObject({ state: "done", invalid_attempts: 1 });
  });

  it("cancels and deletes a running batch once its scope switches batch off, and the single claim takes the job", async () => {
    const api = setup();
    await runnerOf(api).tick();
    const off = batchSettings({ on: false });
    const service = serviceOf(off);
    await runnerOf(api, off, service).tick();
    expect(api.count("POST cancel")).toBe(1);
    expect(api.count("DELETE batch")).toBe(1);
    expect(jobOf(w.db)).toMatchObject({ state: "queued", attempts: 0, batch_id: null });
    expect((await service.claim({ runner: "internal", scopes: ["acme"], limit: 5 })).map((j) => j.job)).toEqual(["acme-j0001"]);
  });

  it("reserves a batch at the batch price under the cap and frees the reservation once collected", async () => {
    // A meeting reserves its need at 15 USD/MTok, half of it at the batch price, far below the 3 USD of its limit (D436):
    // the cap holds one and a half of these reservations, so one fits and two do not.
    const api = setup(batchSettings({ budget: 1 }), ["jamie:m1", M2]);
    const atClaim = batchReservationOf("jamie:m1");
    expect(batchReservationOf(M2)).toBe(atClaim);
    expect(atClaim).toBeLessThan(3);
    const scope = w.settings.memory.scopes.acme;
    if (scope === undefined) throw new Error("scope acme expected");
    scope.budgets.extraction_usd_month = 1.5 * atClaim;
    const runner = runnerOf(api);
    await runner.tick();
    // The batch holds the need `prepare` measured from the rendered prompts.
    const held = batchReservationOf("jamie:m1", needOf("jamie:m1"));
    expect(batchRow(w.db)).toMatchObject({ requests: 1, reserved_usd: held });
    expect(jobOf(w.db, M2)).toMatchObject({ state: "queued" });
    expect(batchReservedUsd(w.db)).toBe(held);
    expect(await w.service.claim({ runner: "internal", scopes: ["acme"], limit: 5 })).toEqual([]);
    api.end();
    await runner.tick();
    expect(batchRow(w.db)).toMatchObject({ requests: 1 });
    expect(batchReservedUsd(w.db)).toBe(batchReservationOf(M2, needOf(M2)));
    expect(jobOf(w.db)).toMatchObject({ state: "done" });
    expect(jobOf(w.db, M2)).toMatchObject({ state: "batched" });
  });

  it("moves a job to the live lane after two failures in a batch", async () => {
    const api = setup();
    api.answer = () => ({ type: "expired" });
    const runner = runnerOf(api);
    await runner.tick();
    api.end();
    await runner.tick();
    expect(jobOf(w.db)).toMatchObject({ state: "retry_wait", attempts: 1, lane: "batch" });
    later(2);
    await runner.tick();
    api.end();
    await runner.tick();
    expect(jobOf(w.db)).toMatchObject({ state: "retry_wait", attempts: 2, lane: "live" });
    expect(w.logs.some((l) => l.includes("extraction-batch-fallback"))).toBe(true);
    expect(api.count("DELETE batch")).toBe(2);
  });

  it("repeats a failed DELETE after collecting until it holds", async () => {
    const api = setup();
    api.deleteFailures = 1;
    const runner = runnerOf(api);
    await runner.tick();
    api.end();
    await runner.tick();
    expect(batchRow(w.db)).toMatchObject({ state: "collected" });
    expect(batchHealth(w.db, w.now.at)).toMatchObject({ open: 0, undeleted: 1 });
    await runner.tick();
    expect(batchRow(w.db)).toMatchObject({ state: "deleted" });
    expect(api.count("DELETE batch")).toBe(2);
  });

  it("puts the jobs of a batch the provider no longer knows back in the queue", async () => {
    const api = setup();
    const runner = runnerOf(api);
    await runner.tick();
    api.batches.clear();
    await runner.tick();
    // Back in the queue without an attempt counted, and in the next batch of the same tick; what ran is unknown, so
    // the whole reservation of the batch counts as spent.
    expect(jobOf(w.db)).toMatchObject({ state: "batched", attempts: 0 });
    expect(api.count("POST batches")).toBe(2);
    expect(batchHealth(w.db, w.now.at)).toMatchObject({ open: 1, lost: 1 });
    expect(usageOf(w.db).usd).toBe(reservedOf(w.db));
    // Past the provider's 29 days a lost batch holds nothing any more and no longer warns.
    expect(batchHealth(w.db, new Date(w.now.at.getTime() + 30 * 86_400_000))).toMatchObject({ lost: 0 });
  });

  it("sends no batch for a scope whose providers_allowed lacks the provider", async () => {
    const api = setup(batchSettings({ providers: ["typesafe"] }));
    await runnerOf(api).tick();
    expect(api.calls).toEqual([]);
    expect(jobOf(w.db)).toMatchObject({ state: "skipped", outcome: "skipped" });
  });

  it("never puts a fresh version in a batch, also while a backfill batch runs", async () => {
    const api = setup();
    const runner = runnerOf(api);
    await runner.tick();
    seedMeeting(w.db, M2);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: M2, version: 1, extract: true });
    expect(jobOf(w.db, M2)).toMatchObject({ state: "queued", lane: "live" });
    expect((await w.service.claim({ runner: "internal", scopes: ["acme"], limit: 5 })).map((j) => j.job)).toEqual(["acme-j0002"]);
    expect(batchRow(w.db)).toMatchObject({ requests: 1 });
  });

  it("runs the backfill in a batch beside the subscription runner, which gets the fresh mail and never a batch job", async () => {
    const api = setup(batchSettings({ runner: "external" }));
    expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 5 })).toEqual([]);
    expect(jobOf(w.db)).toMatchObject({ state: "queued", lane: "batch" });
    seedMeeting(w.db, M2);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: M2, version: 1, extract: true });
    expect((await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 5 })).map((j) => j.job)).toEqual(["acme-j0002"]);
    await runnerOf(api).tick();
    expect(jobOf(w.db)).toMatchObject({ state: "batched" });
    expect(api.batches.get("msgbatch_1")?.requests.map((r) => r.custom_id.replace(/^b[0-9a-f]{16}_/, ""))).toEqual(["j0001_w1"]);
    api.end();
    await runnerOf(api).tick();
    expect(jobOf(w.db)).toMatchObject({ state: "done" });
    expect(jobOf(w.db, M2)).toMatchObject({ state: "claimed", lane: "live" });
  });

  it("cancels a running batch after a profile change, books what ran without delivering, deletes it, its jobs end failed(profile-replaced)", async () => {
    const api = setup();
    await runnerOf(api).tick();
    const changed = batchSettings({ model: "claude-opus-5-5" });
    await runnerOf(api, changed, serviceOf(changed)).tick();
    // The new profile's backfill job goes into a new batch in the same tick.
    expect(api.calls).toEqual(["POST batches", "GET batch", "POST cancel", "GET results", "DELETE batch", "POST batches"]);
    expect(w.proposals.proposals).toHaveLength(0);
    expect(w.db.prepare("SELECT state, batch_id, json_extract(outcome, '$.error') AS error FROM extraction_job WHERE id = 'acme-j0001'").get()).toEqual({
      state: "failed",
      batch_id: null,
      error: "profile-replaced",
    });
    expect(w.db.prepare("SELECT state FROM extraction_batch WHERE provider_id = 'msgbatch_1'").pluck().get()).toBe("deleted");
  });

  it("books the usage of a batch that ended before the profile change, and delivers nothing of it", async () => {
    const api = setup();
    await runnerOf(api).tick();
    api.end();
    const changed = batchSettings({ model: "claude-opus-5-5" });
    await runnerOf(api, changed, serviceOf(changed)).tick();
    expect(api.count("POST cancel")).toBe(0);
    expect(w.proposals.proposals).toHaveLength(0);
    expect(w.db.prepare("SELECT sum(cost_usd) FROM extraction_usage WHERE job_id = 'acme-j0001'").pluck().get()).toBeCloseTo(BATCH_COST, 10);
    expect(w.db.prepare("SELECT json_extract(outcome, '$.error') FROM extraction_job WHERE id = 'acme-j0001'").pluck().get()).toBe("profile-replaced");
  });

  /** The batch's job as the process of `p4` left it at the switch. */
  function underP4(): string {
    const profile = profileOf(w.settings);
    if (profile === null) throw new Error("profile expected");
    const p4 = profileHash({ ...profile, prompt_version: "p4" });
    w.db.prepare("UPDATE extraction_job SET profile_hash = ?").run(p4);
    return p4;
  }

  it("lets the batch of a superseded prompt version run to its end and delivers it as that version's result (D476)", async () => {
    const api = setup();
    await runnerOf(api).tick();
    const p4 = underP4();
    await runnerOf(api).tick();
    expect(api.count("POST cancel")).toBe(0);
    api.end();
    await runnerOf(api).tick();
    expect(w.db.prepare("SELECT profile_hash, state FROM extraction_job").all()).toEqual([{ profile_hash: p4, state: "done" }]);
    expect(w.proposals.proposals.length).toBeGreaterThan(0);
    expect(api.count("POST batches")).toBe(1);
  });

  it("carries a superseded job over when its batch is lost at the provider, instead of ending it as profile-replaced (D476)", async () => {
    const api = setup();
    await runnerOf(api).tick();
    underP4();
    api.batches.clear();
    await runnerOf(api).tick();
    await runnerOf(api).tick();
    expect(w.db.prepare("SELECT profile_hash, state, attempts FROM extraction_job").all()).toEqual([{ profile_hash: currentProfileHash(w.settings), state: "batched", attempts: 0 }]);
  });

  it("writes the batch lane for backfill, revived and requeued jobs while the switch is on", () => {
    setup();
    const hash = currentProfileHash(w.settings) ?? "";
    insert(w.db, "extraction_job", { seq: 10, id: "acme-j0010", source_id: "jamie:m1", source_version: 2, profile_hash: hash, state: "failed", outcome: JSON.stringify({ state: "failed", error: "profile-replaced" }), created_at: "2026-03-12T10:00:00Z", updated_at: "2026-03-12T10:00:00Z" });
    insert(w.db, "extraction_job", { seq: 11, id: "acme-j0011", source_id: "jamie:m1", source_version: 3, profile_hash: hash, state: "rejected_output", outcome: JSON.stringify({ state: "rejected_output", issues: [] }), rejected_code: "secret-detected", rejected_ruleset: "r1", created_at: "2026-03-12T10:00:00Z", updated_at: "2026-03-12T10:00:00Z" });
    backfill(w.db, "acme", w.settings, w.now.at);
    const lanes = w.db.prepare("SELECT id, lane FROM extraction_job ORDER BY seq").all();
    expect(lanes).toEqual([
      { id: "acme-j0010", lane: "batch" },
      { id: "acme-j0011", lane: "batch" },
      { id: "acme-j0012", lane: "batch" },
    ]);
    expect(requeueSecretRejected(w.db, hash, "r1", w.now.at)).toBe(0);
  });
});
