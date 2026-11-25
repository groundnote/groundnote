import { afterEach, describe, expect, it } from "vitest";
import { ClaimedJob, profileHash } from "../../../src/contracts/extraction.js";
import type { Db } from "../../../src/db/connection.js";
import { BATCH_PRICE_FACTOR, maxCostUsd, priceOf } from "../../../src/config/memory/index.js";
import { grantEstimateUsd } from "../../../src/extraction/estimate.js";
import { grantedTokens, measureOpen, needTokens, requeueSecretRejected, spentUsd, tokensUsed } from "../../../src/extraction/jobs.js";
import { extractionBackfill } from "../../../src/extraction/ops.js";
import { BackfillRequest } from "../../../src/extraction/ops-schemas.js";
import { currentProfileHash, profileOf } from "../../../src/extraction/profile.js";
import { insert } from "../../support/db.js";
import { MODEL, seedMeeting, settingsWith, world, type World } from "./setup.js";

const worlds: World[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
});

const AT = "2026-03-12T10:00:00Z";

function hashes(w: World): { p3: string; current: string } {
  const profile = profileOf(w.settings);
  const current = currentProfileHash(w.settings);
  if (profile === null || current === null) throw new Error("profile expected");
  return { p3: profileHash({ ...profile, prompt_version: "p3" }), current };
}

function job(db: Db, seq: number, source: string, hash: string, outcome: Record<string, unknown>): void {
  seedMeeting(db, source);
  const state = String(outcome.state);
  insert(db, "extraction_job", { seq, id: `acme-j${String(seq).padStart(4, "0")}`, source_id: source, source_version: 1, profile_hash: hash, state, outcome: JSON.stringify(outcome), created_at: AT, updated_at: AT });
}

/**
 * Invented versions: two read in part under p3, one at the limit under the current version, two other p3 results, and
 * one each under p3 and the current version at a limit no lower than the meeting limit of today (400 000), which would end there again.
 */
function seed(db: Db, h: { p3: string; current: string }): void {
  job(db, 1, "jamie:cut1", h.p3, { state: "failed", error: "token-limit:100000" });
  job(db, 2, "jamie:cut2", h.p3, { state: "done", entries: 1, attachments_not_read: [2] });
  job(db, 3, "jamie:whole", h.p3, { state: "done", entries: 1 });
  job(db, 4, "jamie:lost", h.p3, { state: "failed", error: "lease-expired" });
  job(db, 5, "jamie:cut3", h.current, { state: "failed", error: "token-limit:300000" });
  job(db, 6, "jamie:held3", h.p3, { state: "failed", error: "token-limit:500000" });
  job(db, 7, "jamie:held4", h.current, { state: "failed", error: "token-limit:400000" });
  insert(db, "extraction_entry", { job_id: "acme-j0002", n: 1, kind: "commitment", outcome: "created", ref: "rule/acme-r0001", code: null, at: AT });
  insert(db, "extraction_entry", { job_id: "acme-j0005", n: 1, kind: "commitment", outcome: "created", ref: "rule/acme-r0002", code: null, at: AT });
}

const rows = (db: Db): unknown[] => db.prepare("SELECT id, source_id, profile_hash, state, outcome FROM extraction_job ORDER BY seq").all();

describe("extraction backfill --cut queues the versions read in part under the current profile (D438)", () => {
  it("queues a job that ran out on the subscription runner once the API runner serves it, whose estimate gives a lower mark (D451)", () => {
    const extraction = { enabled: true, model: MODEL, runner: "internal", api_key_env: "GROUNDNOTE_EXTRACTION_KEY", price: { input_usd_per_mtok: 3, output_usd_per_mtok: 15 } };
    const w = world(settingsWith({ extraction }));
    worlds.push(w);
    // 104 000 is the mark of `external` (factor 2.4), 48 000 the one in force for `internal`: the yardstick changed with the runner.
    job(w.db, 1, "jamie:external", hashes(w).current, { state: "failed", error: "token-estimate-exhausted:104000" });
    job(w.db, 2, "jamie:internal", hashes(w).current, { state: "failed", error: "token-estimate-exhausted:48000" });
    expect(extractionBackfill(w.db, "acme", w.settings, w.now.at, { cut: true }).cut).toMatchObject({ estimate_exhausted: 1, estimate_exhausted_held: 1 });
    expect(w.db.prepare("SELECT source_id, state FROM extraction_job ORDER BY seq").all()).toEqual([
      { source_id: "jamie:external", state: "queued" },
      { source_id: "jamie:internal", state: "failed" },
    ]);
  });

  it("queues a job that ran out of its estimate once the estimate in force gives another mark, and counts those of the same mark as held (D451)", () => {
    const w = world();
    worlds.push(w);
    const h = hashes(w);
    // 104 000 is the mark of the estimate in force (2 × (60 000 / 3 × 2.4 + 4 000)); 48 000 that of the estimate before D450.
    job(w.db, 1, "jamie:old", h.current, { state: "failed", error: "token-estimate-exhausted:48000" });
    job(w.db, 2, "jamie:same", h.current, { state: "failed", error: "token-estimate-exhausted:104000" });
    expect(extractionBackfill(w.db, "acme", w.settings, w.now.at, { cut: true })).toEqual({
      scope: "acme",
      created: 1,
      cut: { token_limit: 0, attachments_not_read: 0, token_limit_held: 0, estimate_exhausted: 1, estimate_exhausted_held: 1 },
    });
    expect(w.db.prepare("SELECT source_id, state FROM extraction_job ORDER BY seq").all()).toEqual([
      { source_id: "jamie:old", state: "queued" },
      { source_id: "jamie:same", state: "failed" },
    ]);
  });

  it("without the switch queues none of them", () => {
    const w = world();
    worlds.push(w);
    const h = hashes(w);
    seed(w.db, h);
    const before = rows(w.db);
    expect(extractionBackfill(w.db, "acme", w.settings, w.now.at)).toEqual({ scope: "acme", created: 0, secret_requeued: 0 });
    expect(rows(w.db)).toEqual(before);
  });

  it("queues a p3 token-limit and a p3 attachments_not_read version under the current version, reruns a current token-limit job, keeps the old jobs, and a second call queues nothing", () => {
    const w = world();
    worlds.push(w);
    const h = hashes(w);
    seed(w.db, h);
    const p3Before = w.db.prepare("SELECT * FROM extraction_job WHERE profile_hash = ? ORDER BY seq").all(h.p3);

    expect(extractionBackfill(w.db, "acme", w.settings, w.now.at, { cut: true })).toEqual({ scope: "acme", created: 3, cut: { token_limit: 2, attachments_not_read: 1, token_limit_held: 2, estimate_exhausted: 0, estimate_exhausted_held: 0 } });

    // The p3 jobs stay as they were: result and provenance of their version under p3, entries included.
    expect(w.db.prepare("SELECT * FROM extraction_job WHERE profile_hash = ? ORDER BY seq").all(h.p3)).toEqual(p3Before);
    expect(w.db.prepare("SELECT job_id FROM extraction_entry ORDER BY job_id").pluck().all()).toEqual(["acme-j0002"]);
    const current = w.db.prepare("SELECT id, source_id, state, outcome, attempts FROM extraction_job WHERE profile_hash = ? ORDER BY source_id").all(h.current);
    expect(current).toEqual([
      { id: "acme-j0008", source_id: "jamie:cut1", state: "queued", outcome: null, attempts: 0 },
      { id: "acme-j0009", source_id: "jamie:cut2", state: "queued", outcome: null, attempts: 0 },
      { id: "acme-j0005", source_id: "jamie:cut3", state: "queued", outcome: null, attempts: 0 },
      { id: "acme-j0007", source_id: "jamie:held4", state: "failed", outcome: JSON.stringify({ state: "failed", error: "token-limit:400000" }), attempts: 0 },
    ]);

    expect(extractionBackfill(w.db, "acme", w.settings, w.now.at, { cut: true })).toEqual({ scope: "acme", created: 0, cut: { token_limit: 0, attachments_not_read: 0, token_limit_held: 2, estimate_exhausted: 0, estimate_exhausted_held: 0 } });
  });

  it("touches only the scope file it is called on", () => {
    const w = world();
    worlds.push(w);
    const h = hashes(w);
    const beta = w.stores.scopes.open("beta");
    seed(w.db, h);
    seed(beta, h);
    const betaBefore = rows(beta);
    expect(extractionBackfill(w.db, "acme", w.settings, w.now.at, { cut: true }).cut).toEqual({ token_limit: 2, attachments_not_read: 1, token_limit_held: 2, estimate_exhausted: 0, estimate_exhausted_held: 0 });
    expect(rows(beta)).toEqual(betaBefore);
    expect(extractionBackfill(beta, "beta", w.settings, w.now.at, { cut: true }).cut).toEqual({ token_limit: 2, attachments_not_read: 1, token_limit_held: 2, estimate_exhausted: 0, estimate_exhausted_held: 0 });
  });
});

describe("a job queued again in place starts a new pass (D438)", () => {
  it("grants the rerun of a token-limit job its whole need although its first pass booked nearly the whole limit", async () => {
    const w = world();
    worlds.push(w);
    const h = hashes(w);
    job(w.db, 1, "jamie:cut3", h.current, { state: "failed", error: "token-limit:300000" });
    insert(w.db, "extraction_usage", { job_id: "acme-j0001", month: "2026-03", input_tokens: 390_000, output_tokens: 9_000, charged_tokens: 399_000, cost_usd: 0.5, at: AT });
    const spent = spentUsd(w.db, "Europe/Berlin", w.now.at);
    expect(extractionBackfill(w.db, "acme", w.settings, w.now.at, { cut: true }).cut?.token_limit).toBe(1);
    expect(tokensUsed(w.db, "acme-j0001")).toBe(0);
    const claimed = ClaimedJob.parse((await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 }))[0]);
    expect(claimed.max_tokens).toBe(needTokens(w.db, "acme-j0001"));
    expect(claimed.max_tokens).toBeGreaterThan(1_000);
    expect(spentUsd(w.db, "Europe/Berlin", w.now.at)).toBe(spent);
  });

  it("counts against the rerun of a secret-detected rejection only what the rerun books", () => {
    const w = world();
    worlds.push(w);
    const h = hashes(w);
    seedMeeting(w.db, "jamie:secret");
    insert(w.db, "extraction_job", { seq: 1, id: "acme-j0001", source_id: "jamie:secret", source_version: 1, profile_hash: h.current, state: "rejected_output", rejected_code: "secret-detected", rejected_ruleset: "r1", outcome: JSON.stringify({ state: "rejected_output", issues: ["secret"] }), created_at: AT, updated_at: AT });
    insert(w.db, "extraction_usage", { job_id: "acme-j0001", month: "2026-03", input_tokens: 5_000, output_tokens: 500, charged_tokens: 5_500, cost_usd: 0.01, at: AT });
    expect(requeueSecretRejected(w.db, h.current, w.settings.ruleset, w.now.at)).toBe(1);
    expect(tokensUsed(w.db, "acme-j0001")).toBe(0);
    insert(w.db, "extraction_usage", { job_id: "acme-j0001", month: "2026-03", input_tokens: 700, output_tokens: 50, charged_tokens: 750, cost_usd: 0.001, at: AT });
    expect(tokensUsed(w.db, "acme-j0001")).toBe(750);
  });

  it("starts a new pass for a job backfill revives after a fault of the service", () => {
    const w = world();
    worlds.push(w);
    const h = hashes(w);
    job(w.db, 1, "jamie:fault", h.current, { state: "failed", error: "deliver-failed:TypeError" });
    insert(w.db, "extraction_usage", { job_id: "acme-j0001", month: "2026-03", input_tokens: 90_000, output_tokens: 4_000, charged_tokens: 94_000, cost_usd: 0.2, at: AT });
    extractionBackfill(w.db, "acme", w.settings, w.now.at);
    expect(w.db.prepare("SELECT state FROM extraction_job WHERE id = 'acme-j0001'").pluck().get()).toBe("queued");
    expect(tokensUsed(w.db, "acme-j0001")).toBe(0);
  });
});

describe("extraction backfill --cut: lane and empty results (D438)", () => {
  it("queues on the batch lane while batch is on for the scope, also an empty p3 result that names attachments_not_read", () => {
    const w = world(settingsWith({ scopes: { acme: { extraction_batch: true } } }));
    worlds.push(w);
    const h = hashes(w);
    job(w.db, 1, "jamie:empty", h.p3, { state: "empty", attachments_not_read: [1, 3] });
    job(w.db, 2, "jamie:cut3", h.current, { state: "failed", error: "token-limit:300000" });
    expect(extractionBackfill(w.db, "acme", w.settings, w.now.at, { cut: true }).cut).toEqual({ token_limit: 1, attachments_not_read: 1, token_limit_held: 0, estimate_exhausted: 0, estimate_exhausted_held: 0 });
    expect(w.db.prepare("SELECT source_id, state, lane FROM extraction_job WHERE profile_hash = ? ORDER BY source_id").all(h.current)).toEqual([
      { source_id: "jamie:cut3", state: "queued", lane: "batch" },
      { source_id: "jamie:empty", state: "queued", lane: "batch" },
    ]);
  });
});

describe("extraction backfill --cut queues nothing but the versions read in part, and --dry-run keeps nothing (D438)", () => {
  /** Beside the cut versions: a version without any job and a current job a fault of the service ended, both of the plain backfill. */
  function seedRest(db: Db, h: { p3: string; current: string }): void {
    seed(db, h);
    seedMeeting(db, "jamie:new");
    job(db, 8, "jamie:fault", h.current, { state: "failed", error: "deliver-failed:TypeError" });
  }

  const everything = (db: Db): unknown[] => [rows(db), db.prepare("SELECT * FROM extraction_entry ORDER BY job_id").all(), db.prepare("SELECT id, need_tokens, windows, tokens_before_pass FROM extraction_job ORDER BY seq").all()];

  it("--cut leaves the version without a job and the job a fault ended to the plain backfill", () => {
    const w = world();
    worlds.push(w);
    seedRest(w.db, hashes(w));
    expect(extractionBackfill(w.db, "acme", w.settings, w.now.at, { cut: true })).toEqual({ scope: "acme", created: 3, cut: { token_limit: 2, attachments_not_read: 1, token_limit_held: 2, estimate_exhausted: 0, estimate_exhausted_held: 0 } });
    expect(w.db.prepare("SELECT count(*) FROM extraction_job WHERE source_id = 'jamie:new'").pluck().get()).toBe(0);
    expect(w.db.prepare("SELECT state FROM extraction_job WHERE id = 'acme-j0008'").pluck().get()).toBe("failed");
  });

  it("--cut --dry-run answers the counts of --cut, measures what it would queue and keeps nothing", () => {
    const w = world();
    worlds.push(w);
    seedRest(w.db, hashes(w));
    const before = everything(w.db);
    const answer = extractionBackfill(w.db, "acme", w.settings, w.now.at, { cut: true, dry_run: true });
    expect(answer).toMatchObject({ scope: "acme", created: 3, cut: { token_limit: 2, attachments_not_read: 1, token_limit_held: 2, estimate_exhausted: 0, estimate_exhausted_held: 0 } });
    expect(answer.dry_run).toMatchObject({ versions_without_job: 2, queued_again: 1, over_limit: 0 });
    expect(answer.dry_run?.need_tokens).toBeGreaterThan(0);
    expect(answer.dry_run?.max_usd).toBeGreaterThan(0);
    expect(everything(w.db)).toEqual(before);
    expect(w.db.inTransaction).toBe(false);
  });

  it("--dry-run of the plain backfill counts the version without a job and the job a fault ended, and keeps nothing", () => {
    const w = world();
    worlds.push(w);
    seedRest(w.db, hashes(w));
    const before = everything(w.db);
    const answer = extractionBackfill(w.db, "acme", w.settings, w.now.at, { dry_run: true });
    expect(answer).toMatchObject({ scope: "acme", created: 2, dry_run: { versions_without_job: 1, queued_again: 1, over_limit: 0 } });
    expect(everything(w.db)).toEqual(before);
    expect(extractionBackfill(w.db, "acme", w.settings, w.now.at)).toEqual({ scope: "acme", created: 2, secret_requeued: 0 });
  });

  it("refuses --cut together with --expired", () => {
    expect(BackfillRequest.safeParse({ cut: true, expired: true }).success).toBe(false);
    expect(BackfillRequest.safeParse({ cut: true, dry_run: true }).success).toBe(true);
  });
});

describe("what --dry-run counts is what the call queues and its claims would grant (D438)", () => {
  function seedRest(db: Db, h: { p3: string; current: string }): void {
    seed(db, h);
    seedMeeting(db, "jamie:new");
  }
  const queuedIds = (db: Db): string[] => db.prepare("SELECT id FROM extraction_job WHERE state IN ('queued','retry_wait','budget') ORDER BY id").pluck().all() as string[];

  it("counts exactly the tokens the queued jobs are granted once measured", () => {
    const w = world();
    worlds.push(w);
    seedRest(w.db, hashes(w));
    const preview = extractionBackfill(w.db, "acme", w.settings, w.now.at, { dry_run: true }).dry_run;
    extractionBackfill(w.db, "acme", w.settings, w.now.at);
    measureOpen(w.db, "acme", w.settings);
    const limit = w.settings.memory.extraction.max_tokens_per_job.jamie;
    const granted = queuedIds(w.db).reduce((sum, id) => sum + grantedTokens(needTokens(w.db, id), limit), 0);
    expect(preview?.need_tokens).toBe(granted);
    const price = priceOf(w.settings.memory.extraction) ?? { input_usd_per_mtok: 0, output_usd_per_mtok: 0 };
    const windowsOf = (id: string): number => w.db.prepare("SELECT windows FROM extraction_job WHERE id = ?").pluck().get(id) as number;
    const cost = queuedIds(w.db).reduce((sum, id) => sum + grantEstimateUsd(grantedTokens(needTokens(w.db, id), limit), windowsOf(id), price), 0);
    expect(preview?.max_usd).toBeCloseTo(maxCostUsd(granted, price), 9);
    expect(preview?.estimate_usd).toBeCloseTo(cost, 9);
    expect(preview?.estimate_usd).toBeLessThan(preview?.max_usd ?? 0);
  });

  it("counts a job over its limit apart and grants it nothing", () => {
    const w = world(settingsWith({ extraction: { enabled: true, model: MODEL, max_tokens_per_job: { jamie: 1_000 } } }));
    worlds.push(w);
    seedRest(w.db, hashes(w));
    expect(extractionBackfill(w.db, "acme", w.settings, w.now.at, { dry_run: true }).dry_run).toEqual({ versions_without_job: 1, queued_again: 0, over_limit: 1, need_tokens: 0, max_usd: 0, estimate_usd: 0 });
  });

  it("prices a job of the batch lane at the batch price, as its claim reserves it", () => {
    // The batch runner calls the API, so its lane is measured at the input factor of `internal` (D450, review R3).
    const extraction = { enabled: true, model: MODEL, runner: "internal", api_key_env: "GROUNDNOTE_EXTRACTION_KEY", price: { input_usd_per_mtok: 3, output_usd_per_mtok: 15 } };
    const live = world(settingsWith({ extraction }));
    const batch = world(settingsWith({ extraction, scopes: { acme: { trait_keys: ["contact.preferred_channel"], extraction_batch: true } } }));
    worlds.push(live, batch);
    seedRest(live.db, hashes(live));
    seedRest(batch.db, hashes(batch));
    const atLive = extractionBackfill(live.db, "acme", live.settings, live.now.at, { dry_run: true }).dry_run;
    const atBatch = extractionBackfill(batch.db, "acme", batch.settings, batch.now.at, { dry_run: true }).dry_run;
    expect(atBatch?.need_tokens).toBe(atLive?.need_tokens);
    expect(atBatch?.max_usd).toBeCloseTo((atLive?.max_usd ?? 0) * BATCH_PRICE_FACTOR, 9);
    expect(atBatch?.estimate_usd).toBeCloseTo((atLive?.estimate_usd ?? 0) * BATCH_PRICE_FACTOR, 9);
  });

  it("keeps nothing and shows the cause when SQLite rolls back on its own halfway", () => {
    const w = world();
    worlds.push(w);
    seedRest(w.db, hashes(w));
    const before = rows(w.db);
    // Fires in `measureOpen`, after the call queued its jobs; RAISE(ROLLBACK) ends the transaction as an I/O error would.
    w.db.exec("CREATE TRIGGER boom BEFORE UPDATE OF need_tokens ON extraction_job BEGIN SELECT RAISE(ROLLBACK, 'boom'); END");
    expect(() => extractionBackfill(w.db, "acme", w.settings, w.now.at, { dry_run: true })).toThrow("boom");
    expect(rows(w.db)).toEqual(before);
    expect(w.db.inTransaction).toBe(false);
  });
});
