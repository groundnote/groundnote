import { afterEach, describe, expect, it } from "vitest";
import { ClaimedJob, type Usage } from "../../../src/contracts/extraction.js";
import { ExtractionListener } from "../../../src/extraction/listener.js";
import { ExtractionService } from "../../../src/extraction/service.js";
import { jsonLogger } from "../../../src/log.js";
import { kindsPort } from "../kinds/fixture.js";
import { insert } from "../../support/db.js";
import { tombstone } from "../../support/redaction.js";
import { commitment, MODEL, result, seedMeeting, SEGMENTS, settingsWith, SOURCE, USAGE, world, type World } from "./setup.js";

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
    const w = setup(settingsWith({ extraction: { enabled: true, model: MODEL, max_tokens_per_job: 100_000 } }));
    const job = await claimOne(w);
    expect(await deliver(w, job, result(), { input_tokens: 100_000, output_tokens: 200, cost_usd: null })).toMatchObject({ ok: true, response: { outcome: { state: "failed", error: "token-limit:100000" } } });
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

  it("names the links of its proposals that fell away in the outcome (D416)", async () => {
    const w = setup();
    const job = await claimOne(w);
    const propose = w.proposals.propose.bind(w.proposals);
    w.proposals.propose = async (proposal) => {
      const answer = await propose(proposal);
      return answer.outcome === "created" || answer.outcome === "waiting" ? { ...answer, links_dropped: 2 } : answer;
    };
    expect(await deliver(w, job, result())).toMatchObject({ ok: true, response: { outcome: { state: "done", entries: 1, links_dropped: 2 } } });
    expect(outcome(w)).toEqual({ state: "done", entries: 1, links_dropped: 2 });
  });
});

describe("from delivery through the real port (D410)", () => {
  /** The service of `w`, filing through the real `KindsProposalPort` instead of the fake. */
  function realService(w: World): ExtractionService {
    // The real intake refuses an entity the store does not hold: Anna, and Bernd as the fake identity port creates him.
    for (const [id, name] of [["acme-e0001", "Anna Beispiel"], ["acme-e9001", "Bernd Muster"]] as const) {
      insert(w.db, "entity", { seq: Number(id.slice(-4)), id, scope: "acme", created_at: "2026-03-12T10:00:00Z", created_by: "human" });
      insert(w.db, "entity_version", {
        id, version: 1, type: "person", name, aliases: "[]", parent_id: null, status: "unconfirmed", valid_from: "2026-03-12", valid_to: null,
        evidence: null, change: "create", channel: "api", changed_by: "person:1", changed_at: "2026-03-12T10:00:00Z", reason: "set up",
      });
      insert(w.db, "entity_closure", { ancestor_id: id, descendant_id: id, depth: 0 });
    }
    const proposals = kindsPort({ db: w.db, judge: { judge: () => new Promise(() => undefined) }, supportOn: false });
    return new ExtractionService({ settings: w.settings, scopes: w.stores.scopes, identity: w.identity, proposals, entries: w.entries, log: jsonLogger(() => undefined, () => w.now.at), now: () => w.now.at });
  }

  async function claimFrom(service: ExtractionService): Promise<ClaimedJob> {
    const jobs = await service.claim({ runner: "mini", scopes: ["acme"], limit: 1 });
    expect(jobs).toHaveLength(1);
    return ClaimedJob.parse(jobs[0]);
  }

  it("a done delivery of a newer version replaces through the real port what the older one proposed (D410)", async () => {
    const w = setup();
    const service = realService(w);
    const first = await claimFrom(service);
    expect(await service.deliver(first.job, { lease: first.lease, windows: [{ index: 1, output: result() }], usage: USAGE })).toMatchObject({ ok: true, response: { outcome: { state: "done", entries: 1 } } });
    const oldId = w.db.prepare("SELECT rule_id FROM proposal_key").pluck().get() as string;
    // Version 2 says one sentence more, so its job has a window to extract and files the same quote again.
    newVersion(w);
    for (const segment of [...SEGMENTS, { n: 3, start_s: 30, speaker: "Anna Beispiel", text: "Danke, dann warte ich bis Freitag darauf." }]) insert(w.db, "source_version_segment", { source_id: SOURCE, version: 2, ...segment });
    w.db.prepare("INSERT INTO source_participant (source_id, version, n, name, address) SELECT source_id, 2, n, name, address FROM source_participant WHERE source_id = ? AND version = 1").run(SOURCE);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 2, extract: true });
    const job = await claimFrom(service);
    expect(await service.deliver(job.job, { lease: job.lease, windows: [{ index: 1, output: result() }], usage: USAGE })).toMatchObject({ ok: true, response: { outcome: { state: "done", entries: 1 } } });
    const successor = w.db.prepare("SELECT rule_id FROM proposal_key").pluck().get() as string;
    expect(successor).not.toBe(oldId);
    expect(w.db.prepare("SELECT by_rule_id, cause, source_version FROM proposal_replaced").all()).toEqual([{ by_rule_id: successor, cause: "source-version", source_version: 2 }]);
  });

  it("a proposal replaced by a newer version, never expired, ends the links that followed it (D410, D416)", async () => {
    const w = setup();
    const service = realService(w);
    const first = await claimFrom(service);
    await service.deliver(first.job, { lease: first.lease, windows: [{ index: 1, output: result() }], usage: USAGE });
    const oldId = w.db.prepare("SELECT rule_id FROM proposal_key").pluck().get() as string;
    const at = w.now.at.toISOString();
    insert(w.db, "link", {
      follows_proposal: 1, seq: 1, id: "acme-l0001", from_ref: `rule/${oldId}`, to_ref: "entity/acme-e0001", type: "corroborates", origin: "proposed", confidence: null,
      reason: "Zitat des alten Vorschlags", evidence: null, valid_from: at, valid_to: null, created_at: at, created_by: "service:extraction",
    });
    newVersion(w);
    for (const segment of [...SEGMENTS, { n: 3, start_s: 30, speaker: "Anna Beispiel", text: "Danke, dann warte ich bis Freitag darauf." }]) insert(w.db, "source_version_segment", { source_id: SOURCE, version: 2, ...segment });
    w.db.prepare("INSERT INTO source_participant (source_id, version, n, name, address) SELECT source_id, 2, n, name, address FROM source_participant WHERE source_id = ? AND version = 1").run(SOURCE);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 2, extract: true });
    const job = await claimFrom(service);
    await service.deliver(job.job, { lease: job.lease, windows: [{ index: 1, output: result() }], usage: USAGE });
    expect(w.db.prepare("SELECT cause FROM proposal_replaced WHERE rule_id = ?").pluck().get(oldId)).toBe("source-version");
    expect(w.db.prepare("SELECT count(*) FROM proposal_expiry").pluck().get()).toBe(0);
    expect(w.db.prepare("SELECT valid_to FROM link WHERE id = 'acme-l0001'").pluck().get()).not.toBeNull();
  });

  it("a newer version with nothing new ends empty at the claim and retires through the real port without successor (D410)", async () => {
    const w = setup();
    const service = realService(w);
    const first = await claimFrom(service);
    expect(await service.deliver(first.job, { lease: first.lease, windows: [{ index: 1, output: result() }], usage: USAGE })).toMatchObject({ ok: true, response: { outcome: { state: "done", entries: 1 } } });
    const oldId = w.db.prepare("SELECT rule_id FROM proposal_key").pluck().get() as string;
    newVersion(w);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 2, extract: true });
    expect(await service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
    expect(w.db.prepare("SELECT by_rule_id, cause, source_version FROM proposal_replaced WHERE rule_id = ?").get(oldId)).toEqual({ by_rule_id: null, cause: "source-version", source_version: 2 });
    expect(w.db.prepare("SELECT count(*) FROM proposal_key").pluck().get()).toBe(0);
  });
});

describe("a rule of the previous version's entries erased between claim and send (D473)", () => {
  it("withdrawnBeforeSend releases the job unbooked, and the next claim builds the previous entries without the rule", async () => {
    const w = setup();
    const first = await claimOne(w);
    await deliver(w, first, result());
    newVersion(w);
    for (const segment of [...SEGMENTS, { n: 3, start_s: 30, speaker: "Anna Beispiel", text: "Danke, dann warte ich bis Freitag darauf." }]) insert(w.db, "source_version_segment", { source_id: SOURCE, version: 2, ...segment });
    w.db.prepare("INSERT INTO source_participant (source_id, version, n, name, address) SELECT source_id, 2, n, name, address FROM source_participant WHERE source_id = ? AND version = 1").run(SOURCE);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 2, extract: true });
    const entry = { ref: "rule/acme-0099@1", kind: "rule" as const, statement: "Erfundene Regel aus der ersten Fassung.", said_at: "2026-03-12T09:00:00Z" };
    w.entries.sourceList = [entry];
    const nothing: Usage = { input_tokens: 0, output_tokens: 0, cost_usd: null };
    const job = await claimOne(w);
    expect(job.windows.flatMap((x) => x.pack.previous?.entries ?? []).map((e) => e.ref)).toEqual([entry.ref]);
    expect(w.service.withdrawnBeforeSend(job, nothing)).toBeNull();
    tombstone(w.db, "rule/acme-0099");
    expect(w.service.withdrawnBeforeSend(job, nothing)).toBe("rule-redacted");
    expect(w.db.prepare("SELECT state, attempts FROM extraction_job WHERE source_version = 2").get()).toEqual({ state: "queued", attempts: 0 });
    const again = await claimOne(w);
    expect(again.windows.flatMap((x) => x.pack.previous?.entries ?? [])).toEqual([]);
    expect(w.service.withdrawnBeforeSend(again, nothing)).toBeNull();
  });
});
