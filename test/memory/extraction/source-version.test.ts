import { afterEach, describe, expect, it } from "vitest";
import { ClaimedJob, type Usage } from "../../../src/contracts/extraction.js";
import { ExtractionListener } from "../../../src/extraction/listener.js";
import { insert } from "../../support/db.js";
import { commitment, MODEL, result, seedMeeting, settingsWith, SOURCE, USAGE, world, type World } from "./setup.js";

/**
 * D410 at the service: only a job of the newest own version that ends `done` or `empty` asks the ProposalPort to retire
 * what older versions proposed; a failed, rejected, budget-held or skipped job never does, and a job a newer own version
 * overtook ends `skipped(version-replaced)` and files nothing.
 */

const worlds: World[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
});

function setup(settings = settingsWith()): World {
  const w = world(settings);
  worlds.push(w);
  seedMeeting(w.db);
  new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
  return w;
}

/** A second own version of the meeting; `headings` alone is the heading-only change of D402. */
function newVersion(w: World, changes: string[] = ["segments"]): void {
  w.db
    .prepare(
      `INSERT INTO source_version (source_id, version, title, occurred_at, sender, link, excerpt, fulltext_sha256, changes, fetched_at, feeder)
       SELECT id, 2, title, occurred_at, sender, link, excerpt, fulltext_sha256, ?, fetched_at, feeder FROM source WHERE id = ?`,
    )
    .run(JSON.stringify(changes), SOURCE);
}

async function claimOne(w: World): Promise<ClaimedJob> {
  const jobs = await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 });
  expect(jobs).toHaveLength(1);
  return ClaimedJob.parse(jobs[0]);
}

function deliver(w: World, job: ClaimedJob, output: unknown, usage: Usage = USAGE) {
  return w.service.deliver(job.job, { lease: job.lease, windows: [{ index: 1, output }], usage });
}

function outcome(w: World): unknown {
  return JSON.parse((w.db.prepare("SELECT outcome FROM extraction_job").pluck().get() as string | null) ?? "null");
}

describe("which job outcomes retire outdated proposals (D410, case 3)", () => {
  it("done and empty ask the port to retire, for the job's own source, version and id", async () => {
    const done = setup();
    const job = await claimOne(done);
    expect(await deliver(done, job, result())).toMatchObject({ ok: true, response: { outcome: { state: "done" } } });
    expect(done.proposals.retirements).toEqual([{ scope: "acme", source: SOURCE, version: 1, job: job.job }]);

    const empty = setup();
    const nothing = await claimOne(empty);
    expect(await deliver(empty, nothing, '{"nothing_found": true}')).toMatchObject({ ok: true, response: { outcome: { state: "empty" } } });
    expect(empty.proposals.retirements).toEqual([{ scope: "acme", source: SOURCE, version: 1, job: nothing.job }]);
  });

  it("a failed job retires nothing", async () => {
    const w = setup(settingsWith({ extraction: { enabled: true, model: MODEL, max_tokens_per_job: 1000 } }));
    const job = await claimOne(w);
    expect(await deliver(w, job, result())).toMatchObject({ ok: true, response: { outcome: { state: "failed", error: "token-limit:1000" } } });
    expect(w.proposals.retirements).toEqual([]);
  });

  it("a job that ends rejected_output retires nothing, neither at the first attempt nor at the last", async () => {
    const w = setup();
    const job = await claimOne(w);
    const wrong = result([commitment({ quote: "das hat so niemand gesagt in diesem Meeting" })]);
    expect(await deliver(w, job, wrong)).toMatchObject({ ok: true, response: { outcome: { state: "rejected_output" } } });
    expect(await deliver(w, job, wrong)).toMatchObject({ ok: true, response: { outcome: { state: "rejected_output" }, retry: null } });
    expect(w.proposals.retirements).toEqual([]);
  });

  it("a job held in budget retires nothing", async () => {
    const w = setup(settingsWith({ budgets: { extraction_usd_month: 1 } }));
    insert(w.db, "extraction_usage", { job_id: "acme-j0001", month: "2026-03", input_tokens: 1, output_tokens: 1, cost_usd: 1.5, at: "2026-03-12T11:00:00Z" });
    expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
    expect(outcome(w)).toEqual({ state: "budget" });
    expect(w.proposals.retirements).toEqual([]);
  });
});

describe("a job of an outdated version (D410, case 7)", () => {
  it("ends skipped(version-replaced) at the claim, proposes and retires nothing", async () => {
    const w = setup();
    newVersion(w);
    expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
    expect(outcome(w)).toEqual({ state: "skipped", reason: "version-replaced" });
    expect(w.proposals.proposals).toEqual([]);
    expect(w.proposals.retirements).toEqual([]);
  });

  it("ends skipped(version-replaced) at delivery when the newer version arrived while the runner worked", async () => {
    const w = setup();
    const job = await claimOne(w);
    newVersion(w);
    expect(await deliver(w, job, result())).toEqual({ ok: true, response: { outcome: { state: "skipped", reason: "version-replaced" }, retry: null } });
    expect(outcome(w)).toEqual({ state: "skipped", reason: "version-replaced" });
    expect(w.proposals.proposals).toEqual([]);
    expect(w.proposals.retirements).toEqual([]);
  });

  it("a heading-only newer version overtakes nothing: the job is handed out and files its entry", async () => {
    const w = setup();
    newVersion(w, ["headings"]);
    const job = await claimOne(w);
    expect(await deliver(w, job, result())).toMatchObject({ ok: true, response: { outcome: { state: "done", entries: 1 } } });
    expect(w.proposals.proposals).toHaveLength(1);
  });
});
