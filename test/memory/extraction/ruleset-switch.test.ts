import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaimedJob, profileHash, rulesetProfileHash } from "../../../src/contracts/extraction.js";
import { backfill, health, rehashProfiles, requeueSecretRejected } from "../../../src/extraction/jobs.js";
import { extractionBackfill, rehashOnOpen } from "../../../src/extraction/ops.js";
import { ScopeStore } from "../../../src/db/scope-store.js";
import { currentProfileHash, profileOf, type ExtractionSettings } from "../../../src/extraction/profile.js";
import { ExtractionService } from "../../../src/extraction/service.js";
import { jsonLogger } from "../../../src/log.js";
import { insert } from "../../support/db.js";
import { commitment, result, seedMeeting, settingsWith, USAGE, world, type World } from "./setup.js";

/** D411: a new classification ruleset queues again only what its secret scan rejected. Invented data. */

const AT = "2026-03-12T10:00:00Z";
const R12 = { ...settingsWith(), ruleset: "r12" };
const R13 = { ...settingsWith(), ruleset: "r13" };
const SOURCES = ["jamie:m1", "jamie:m2", "jamie:m3", "jamie:m4"];

const worlds: World[] = [];
const reopened: ScopeStore[] = [];
afterEach(() => {
  for (const s of reopened.splice(0)) s.close();
  for (const w of worlds.splice(0)) w.close();
});

/** The files of `w` opened by a new process whose scope store rewrites after the migrations, as `main` wires it. */
function reopen(w: World, settings: ExtractionSettings): ScopeStore {
  w.stores.scopes.close();
  const log = jsonLogger((line) => w.logs.push(line), () => w.now.at);
  const scopes = new ScopeStore({ dataDir: w.stores.dataDir, scopes: ["acme", "beta"], ops: w.stores.ops, now: () => w.now.at, log, afterMigrate: rehashOnOpen(settings, log) });
  reopened.push(scopes);
  return scopes;
}

function setup(settings: ExtractionSettings = R12): World {
  const w = world(settings);
  worlds.push(w);
  for (const id of SOURCES) seedMeeting(w.db, id);
  return w;
}

/** The service of a new process with other settings on the same files. */
function restart(w: World, settings: ExtractionSettings, scopes: ScopeStore = w.stores.scopes): ExtractionService {
  const log = jsonLogger((line) => w.logs.push(line), () => w.now.at);
  return new ExtractionService({ settings, scopes, identity: w.identity, proposals: w.proposals, entries: w.entries, log, now: () => w.now.at });
}

interface Row {
  source?: string;
  version?: number;
  hash: string;
  state: string;
  outcome: unknown;
  code?: string | null;
  ruleset?: string | null;
}

function job(w: World, seq: number, row: Row): string {
  const id = `acme-j${String(seq).padStart(4, "0")}`;
  insert(w.db, "extraction_job", {
    seq,
    id,
    source_id: row.source ?? "jamie:m1",
    source_version: row.version ?? 1,
    profile_hash: row.hash,
    state: row.state,
    outcome: row.outcome === null ? null : JSON.stringify(row.outcome),
    rejected_code: row.code ?? null,
    rejected_ruleset: row.ruleset ?? null,
    created_at: AT,
    updated_at: AT,
  });
  return id;
}

const REJECTED = { state: "rejected_output", issues: ["entries: refused by intake (secret-detected)"] };
const rejected = (hash: string, code: string, ruleset: string | null, extra: Partial<Row> = {}): Row => ({ hash, state: "rejected_output", outcome: REJECTED, code, ruleset, ...extra });
const hashOf = (settings: ExtractionSettings): string => currentProfileHash(settings) ?? "";

function row(w: World, id: string): Record<string, unknown> {
  return w.db.prepare("SELECT state, outcome, attempts, invalid_attempts, remedy, rejected_code, rejected_ruleset FROM extraction_job WHERE id = ?").get(id) as Record<string, unknown>;
}

async function rejectAsSecret(service: ExtractionService, w: World, job: ClaimedJob): Promise<void> {
  w.proposals.refuseWith("secret-detected", "Remove the secret and propose again.");
  const first = await service.deliver(job.job, { lease: job.lease, windows: [{ index: 1, output: result() }], usage: USAGE });
  expect(first.ok && first.response.retry).toBeTruthy();
  const second = await service.deliver(job.job, { lease: job.lease, windows: [{ index: 1, output: result() }], usage: USAGE });
  expect(second.ok && second.response.outcome.state).toBe("rejected_output");
}

describe("a ruleset switch r12 to r13", () => {
  it("creates no job and claims only what the secret scan of r12 rejected; a rerun under r13 stays", async () => {
    const w = setup();
    const hash = hashOf(R12);
    expect(hashOf(R13)).toBe(hash);
    job(w, 1, { source: "jamie:m1", hash, state: "done", outcome: { state: "done", entries: 1 } });
    job(w, 2, { source: "jamie:m2", hash, state: "empty", outcome: { state: "empty" } });
    job(w, 3, rejected(hash, "intake-refused", "r12", { source: "jamie:m3" }));
    const secret = job(w, 4, rejected(hash, "secret-detected", "r12", { source: "jamie:m4" }));
    const service = restart(w, R13);
    const claimed = await service.claim({ runner: "mini", scopes: ["acme"], limit: 10 });
    expect(claimed.map((c) => c.job)).toEqual([secret]);
    expect(w.db.prepare("SELECT count(*) FROM extraction_job").pluck().get()).toBe(4);
    expect(w.db.prepare("SELECT count(*) FROM extraction_job WHERE outcome LIKE '%profile-replaced%'").pluck().get()).toBe(0);
    const claimedJob = ClaimedJob.parse(claimed[0]);
    await rejectAsSecret(service, w, claimedJob);
    expect(row(w, secret)).toMatchObject({ state: "rejected_output", rejected_code: "secret-detected", rejected_ruleset: "r13" });

    expect(await restart(w, R13).claim({ runner: "mini", scopes: ["acme"], limit: 10 })).toEqual([]);
    expect(extractionBackfill(w.db, "acme", R13, w.now.at)).toEqual({ scope: "acme", created: 0, secret_requeued: 0 });
    expect(w.db.prepare("SELECT count(*) FROM extraction_job").pluck().get()).toBe(4);
  });

  it("a requeued secret job of a version a newer own one overtook ends skipped(version-replaced) without a claim (D410)", async () => {
    const w = setup();
    const old = job(w, 1, rejected(hashOf(R12), "secret-detected", "r12", { source: "jamie:m4" }));
    insert(w.db, "source_version", { source_id: "jamie:m4", version: 2, fetched_at: AT, occurred_at: AT, changes: '["text"]', feeder: "service:1", title: "Neu", sender: null, link: null, excerpt: null, fulltext_sha256: "c".repeat(64) });
    const claimed = await restart(w, R13).claim({ runner: "mini", scopes: ["acme"], limit: 10 });
    expect(claimed.map((c) => c.job)).not.toContain(old);
    expect(JSON.parse(String(row(w, old).outcome))).toEqual({ state: "skipped", reason: "version-replaced" });
  });
});

describe("requeueSecretRejected", () => {
  it("selects exactly secret-detected of the current profile under another or an unknown ruleset, once", () => {
    const w = setup();
    const hash = hashOf(R13);
    const at = (version: number, r: Row): string => job(w, version, { ...r, version });
    const older = at(1, rejected(hash, "secret-detected", "r12"));
    at(2, rejected(hash, "secret-detected", "r13"));
    for (const [i, code] of ["intake-refused", "identity-held", "over-hard-limit", "invalid-output"].entries()) at(3 + i, rejected(hash, code, "r12"));
    at(7, rejected("b".repeat(64), "secret-detected", "r12"));
    const unknown = at(8, rejected(hash, "secret-detected", null));
    expect(requeueSecretRejected(w.db, hash, "r13", w.now.at)).toBe(2);
    expect(w.db.prepare("SELECT id FROM extraction_job WHERE state = 'queued' ORDER BY seq").pluck().all()).toEqual([older, unknown]);
    expect(requeueSecretRejected(w.db, hash, "r13", w.now.at)).toBe(0);
  });

  it("clears the job and its entries and keeps its usage", () => {
    const w = setup();
    const hash = hashOf(R13);
    const id = job(w, 1, rejected(hash, "secret-detected", "r12"));
    w.db.prepare("UPDATE extraction_job SET attempts = 2, invalid_attempts = 1 WHERE id = ?").run(id);
    insert(w.db, "extraction_entry", { job_id: id, n: 1, kind: "commitment", outcome: "refused", ref: null, code: "secret-detected", at: AT });
    insert(w.db, "extraction_entry", { job_id: id, n: 2, kind: "commitment", outcome: "created", ref: "rule/acme-0001@1", code: null, at: AT });
    insert(w.db, "extraction_usage", { job_id: id, month: "2026-03", input_tokens: 10, output_tokens: 5, cost_usd: 0.01, at: AT });
    // the requeued job and one new job for each of the three other sources, which had none
    expect(extractionBackfill(w.db, "acme", R13, w.now.at).created).toBe(4);
    expect(row(w, id)).toEqual({ state: "queued", outcome: null, attempts: 0, invalid_attempts: 0, remedy: null, rejected_code: null, rejected_ruleset: null });
    expect(w.db.prepare("SELECT count(*) FROM extraction_entry WHERE job_id = ?").pluck().get(id)).toBe(0);
    expect(w.db.prepare("SELECT count(*) FROM extraction_usage WHERE job_id = ?").pluck().get(id)).toBe(1);
  });
});

describe("the stamp of a rejection", () => {
  async function claimOne(w: World): Promise<ClaimedJob> {
    insert(w.db, "extraction_job", { seq: 1, id: "acme-j0001", source_id: "jamie:m1", source_version: 1, profile_hash: hashOf(w.settings), state: "queued", created_at: AT, updated_at: AT });
    const jobs = await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 });
    return ClaimedJob.parse(jobs[0]);
  }
  const deliver = (w: World, job: ClaimedJob, output: unknown) => w.service.deliver(job.job, { lease: job.lease, windows: [{ index: 1, output }], usage: USAGE });

  it("secret-detected under the active ruleset", async () => {
    const w = setup();
    await rejectAsSecret(w.service, w, await claimOne(w));
    expect(row(w, "acme-j0001")).toMatchObject({ rejected_code: "secret-detected", rejected_ruleset: "r12" });
  });

  it("secret-detected wins over other intake codes of the same output", async () => {
    const w = setup();
    const job = await claimOne(w);
    let n = 0;
    vi.spyOn(w.proposals, "propose").mockImplementation(() => Promise.resolve({ outcome: "refused", code: n++ % 2 === 0 ? "validation-failed" : "secret-detected", remedy: "Fix it." }));
    const two = result([commitment(), commitment({ statement: "Anna bittet Bernd um die Preisliste.", segment: 1, quote: "schickst du bis Freitag die Preisliste an den Einkauf" })]);
    await deliver(w, job, two);
    const answer = await deliver(w, job, two);
    expect(answer.ok && answer.response.outcome).toEqual({ state: "rejected_output", issues: ["entries: refused by intake (validation-failed)", "entries: refused by intake (secret-detected)"] });
    expect(row(w, "acme-j0001")).toMatchObject({ rejected_code: "secret-detected", rejected_ruleset: "r12" });
  });

  it("intake-refused without a secret, invalid-output after the retry", async () => {
    const w = setup();
    const job = await claimOne(w);
    w.proposals.refuseWith("validation-failed", "Fix it.");
    await deliver(w, job, result());
    await deliver(w, job, result());
    expect(row(w, "acme-j0001")).toMatchObject({ rejected_code: "intake-refused", rejected_ruleset: "r12" });
    const v = setup();
    const other = await claimOne(v);
    await deliver(v, other, { entries: "none" });
    await deliver(v, other, { entries: "none" });
    expect(row(v, "acme-j0001")).toMatchObject({ state: "rejected_output", rejected_code: "invalid-output", rejected_ruleset: "r12" });
  });
});

describe("rehashProfiles on open", () => {
  const profile = profileOf(R12) ?? never();
  const old = (r: string, p = profile): string => rulesetProfileHash(p, r);

  it("rewrites per version only the row of the newest ruleset, sets the ruleset of a rejection and removes the marker", () => {
    const w = setup();
    const done = { state: "done", outcome: { state: "done", entries: 1 } };
    const a = job(w, 1, { ...done, version: 1, hash: old("r12") });
    const r11 = job(w, 2, { ...done, version: 2, hash: old("r11") });
    const r12 = job(w, 3, rejected(old("r12"), "secret-detected", null, { version: 2 }));
    const otherModel = job(w, 4, { ...done, version: 3, hash: old("r12", { ...profile, model: "beispiel-modell-2" }) });
    const fresh = job(w, 5, { ...done, version: 4, hash: profileHash(profile) });
    const beside = job(w, 6, { ...done, version: 4, hash: old("r12") });
    expect(rehashProfiles(w.db, R12)).toEqual({ jobs: 2, rulesets: ["r12"] });
    const hashes = Object.fromEntries((w.db.prepare("SELECT id, profile_hash FROM extraction_job").all() as { id: string; profile_hash: string }[]).map((r) => [r.id, r.profile_hash]));
    expect(hashes).toEqual({ [a]: profileHash(profile), [r11]: old("r11"), [r12]: profileHash(profile), [otherModel]: hashes[otherModel], [fresh]: profileHash(profile), [beside]: old("r12") });
    expect(hashes[otherModel]).not.toBe(profileHash(profile));
    expect(row(w, r12)).toMatchObject({ rejected_ruleset: "r12" });
    expect(w.db.prepare("SELECT count(*) FROM extraction_rehash").pluck().get()).toBe(0);
    expect(rehashProfiles(w.db, R12)).toBeNull();
  });

  it("leaves the marker while extraction is off", () => {
    const w = setup({ ...settingsWith({ extraction: { enabled: false } }), ruleset: "r12" });
    expect(rehashProfiles(w.db, w.settings)).toBeNull();
    expect(w.db.prepare("SELECT count(*) FROM extraction_rehash").pluck().get()).toBe(1);
  });

  const rehashLogs = (w: World): Record<string, unknown>[] =>
    w.logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === "extraction-profile-rehash");

  it("refuses a malformed ruleset and keeps the marker", () => {
    const w = setup();
    expect(() => rehashProfiles(w.db, { ...R12, ruleset: "x12" })).toThrow();
    expect(w.db.prepare("SELECT count(*) FROM extraction_rehash").pluck().get()).toBe(1);
  });

  it("an r12 stock under the old formula, opened and claimed under r13: only the secret job runs, no new job, the rest stays", async () => {
    const w = setup();
    const done = job(w, 1, { source: "jamie:m1", hash: old("r12"), state: "done", outcome: { state: "done", entries: 1 } });
    const secret = job(w, 2, rejected(old("r12"), "secret-detected", null, { source: "jamie:m2" }));
    const intake = job(w, 3, rejected(old("r12"), "intake-refused", null, { source: "jamie:m3" }));
    const empty = job(w, 4, { source: "jamie:m4", hash: old("r12"), state: "empty", outcome: { state: "empty" } });
    seedMeeting(w.db, "jamie:m5");
    // an open job of the old hash must outlive the first sweep after the open, not end failed(profile-replaced)
    const queued = job(w, 5, { source: "jamie:m5", hash: old("r12"), state: "queued", outcome: null });
    const scopes = reopen(w, R13);
    const claimed = await restart(w, R13, scopes).claim({ runner: "mini", scopes: ["acme"], limit: 10 });
    expect(claimed.map((c) => c.job)).toEqual([secret, queued]);
    const db = scopes.open("acme");
    expect(db.prepare("SELECT id, profile_hash, state, rejected_code, rejected_ruleset FROM extraction_job ORDER BY seq").all()).toEqual([
      { id: done, profile_hash: hashOf(R13), state: "done", rejected_code: null, rejected_ruleset: null },
      { id: secret, profile_hash: hashOf(R13), state: "claimed", rejected_code: null, rejected_ruleset: null },
      { id: intake, profile_hash: hashOf(R13), state: "rejected_output", rejected_code: "intake-refused", rejected_ruleset: "r12" },
      { id: empty, profile_hash: hashOf(R13), state: "empty", rejected_code: null, rejected_ruleset: null },
      { id: queued, profile_hash: hashOf(R13), state: "claimed", rejected_code: null, rejected_ruleset: null },
    ]);
    expect(extractionBackfill(db, "acme", R13, w.now.at).created).toBe(0);
  });

  it("right after the open nothing counts as overdue, before any claim or backfill", () => {
    const w = setup();
    SOURCES.forEach((source, i) => job(w, i + 1, { source, hash: old("r12"), state: "done", outcome: { state: "done", entries: 1 } }));
    const later = new Date("2026-03-15T12:00:00.000Z");
    // Without the rehash every version would be due again: a re-extraction, progress for doctor until it stands still.
    expect(health(w.db, hashOf(R12), "Europe/Berlin", later)).toMatchObject({ overdue: 0, reextraction: { open: 4, done: 0 } });
    expect(backfill(w.db, "acme", R12, w.now.at).created).toBe(4);
    const v = setup();
    SOURCES.forEach((source, i) => job(v, i + 1, { source, hash: old("r12"), state: "done", outcome: { state: "done", entries: 1 } }));
    const db = reopen(v, R12).open("acme");
    expect(health(db, hashOf(R12), "Europe/Berlin", later)).toMatchObject({ overdue: 0, reextraction: { open: 0, done: 0 } });
    expect(db.prepare("SELECT count(*) FROM extraction_rehash").pluck().get()).toBe(0);
    expect(rehashLogs(v)).toEqual([expect.objectContaining({ scope: "acme", jobs: 4, rulesets: "r12" })]);
  });
});

function never(): never {
  throw new Error("unreachable");
}
