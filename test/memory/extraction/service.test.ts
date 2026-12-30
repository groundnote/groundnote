import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaimedJob, MAX_ENTRIES_PER_SOURCE, RETRY_DELAYS_S, type Usage } from "../../../src/contracts/extraction.js";
import { ExtractionListener } from "../../../src/extraction/listener.js";
import { extractionBackfill, extractionStatus } from "../../../src/extraction/ops.js";
import { backfill, health, jobById, measureOpen, reservationOf, sweep, transientFailure } from "../../../src/extraction/jobs.js";
import { currentProfileHash } from "../../../src/extraction/profile.js";
import { EXTRACTION_SOURCE_KINDS, reservationsUsd, type ExtractionSourceKind } from "../../../src/config/memory/index.js";
import { insert, jamieSource } from "../../support/db.js";
import { tombstone } from "../../support/redaction.js";
import { BERND, commitment, MODEL, result, seedMeeting, settingsWith, SOURCE, USAGE, world, type World } from "./setup.js";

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

async function claimOne(w: World): Promise<ClaimedJob> {
  const jobs = await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 });
  expect(jobs).toHaveLength(1);
  const job = jobs[0];
  if (job === undefined) throw new Error("no job");
  return ClaimedJob.parse(job);
}

function deliver(w: World, job: ClaimedJob, output: unknown, usage: Usage = USAGE) {
  return w.service.deliver(job.job, { lease: job.lease, windows: [{ index: 1, output }], usage });
}

/** What the open job of `source` reserves at its claim (D436): its need measured from the text, at the price of its kind. */
function reservation(w: World, source = SOURCE): number {
  measureOpen(w.db, "acme", w.settings);
  const row = w.db
    .prepare("SELECT need_tokens AS need, (SELECT kind FROM source WHERE id = extraction_job.source_id) AS kind FROM extraction_job WHERE source_id = ?")
    .get(source) as { need: number; kind: ExtractionSourceKind };
  const reserveUsd = reservationsUsd(w.settings.memory.extraction);
  if (reserveUsd === undefined) throw new Error("a model with a price expected");
  return reservationOf({ reserveUsd, limits: w.settings.memory.extraction.max_tokens_per_job }, row.kind, row.need);
}

/** The monthly cap of extraction; set after `reservation`, which needs the world first. */
function capAt(w: World, usd: number): void {
  w.settings.memory.budgets.extraction_usd_month = usd;
}

function jobState(w: World): { state: string; outcome: string | null } {
  return w.db.prepare("SELECT state, outcome FROM extraction_job").get() as { state: string; outcome: string | null };
}

describe("claim", () => {
  it("hands out one window with a framed prompt, the model and the schema, and nothing a second time", async () => {
    const w = setup();
    const job = await claimOne(w);
    expect(job.model).toBe(MODEL);
    expect(job.windows[0]?.pack.segments.map((s) => s.n)).toEqual([1, 2]);
    expect(job.windows[0]?.pack.participants).toEqual([
      { n: 1, name: "Anna Beispiel", entity: "entity/acme-e0001" },
      { n: 2, name: "Bernd Muster", entity: null },
    ]);
    expect(job.windows[0]?.prompt.user).toMatch(/⟪gn:[0-9a-f]+ untrusted source=src⟫Bernd, schickst du/u);
    expect(job.output_schema).toHaveProperty("oneOf");
    expect(job.windows[0]?.pack.entity_types).toEqual(w.settings.graph.entity_types);
    expect(job.windows[0]?.prompt.user).toContain(`ENTITY TYPES ${w.settings.graph.entity_types.join(", ")}`);
    expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
  });

  it("claims nothing while extraction is off, and the listener writes no job then", async () => {
    const w = world(settingsWith({ extraction: { enabled: false } }));
    worlds.push(w);
    seedMeeting(w.db);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
    expect(w.db.prepare("SELECT count(*) AS n FROM extraction_job").get()).toEqual({ n: 0 });
    expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
  });

  it("ends a job whose source got a tombstone as skipped(source-redacted)", async () => {
    const w = setup();
    insert(w.db, "redaction", { seq: 1, id: "acme-t0001", target: `source/${SOURCE}`, category: "other", decided_by: "person:1", decided_by_identity: "p@example.org", redacted_at: "2026-03-12T11:00:00Z" });
    expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
    expect(JSON.parse(jobState(w).outcome ?? "null")).toEqual({ state: "skipped", reason: "source-redacted" });
  });
});

describe("deliver", () => {
  it("proposes a checked entry with said_at, timestamp and speaker of the cited segment and the new entity from ensure", async () => {
    const w = setup();
    const job = await claimOne(w);
    const answer = await deliver(w, job, result());
    expect(answer).toEqual({ ok: true, response: { outcome: { state: "done", entries: 1 }, retry: null } });
    const [proposal] = w.proposals.proposals;
    expect(proposal?.origin).toEqual({ by: "extraction", job: job.job, profile_hash: currentProfileHash(w.settings) });
    expect(proposal?.source).toMatchObject({ id: SOURCE, version: 1, timestamp_s: 12 });
    expect(proposal?.body).toMatchObject({ kind: "commitment", said_at: "2026-03-12T09:00:12.000Z", speaker: "Bernd Muster", valid_from: "2026-03-12" });
    const details = proposal?.body.details as { debtor: string; creditor: string };
    expect(details.debtor).toMatch(/^entity\/acme-e\d{4,}$/);
    expect(details.creditor).toBe("entity/acme-e0001");
    expect(jobState(w).state).toBe("done");
  });

  it("answers empty for nothing_found", async () => {
    const w = setup();
    const job = await claimOne(w);
    expect(await deliver(w, job, '{"nothing_found": true}')).toEqual({ ok: true, response: { outcome: { state: "empty" }, retry: null } });
    expect(w.proposals.proposals).toEqual([]);
  });

  it("gives an invalid output one more attempt with the remedy, then rejected_output", async () => {
    const w = setup();
    const job = await claimOne(w);
    const wrong = result([commitment({ quote: "das hat so niemand gesagt in diesem Meeting" })]);
    const first = await deliver(w, job, wrong);
    if (!first.ok) throw new Error("refused");
    expect(first.response.outcome.state).toBe("rejected_output");
    expect(first.response.retry?.remedy).toContain("entries[0].quote: quote-not-found-in-segment");
    expect(first.response.retry?.remedy).not.toContain("niemand");
    const second = await deliver(w, job, wrong);
    expect(second).toMatchObject({ ok: true, response: { outcome: { state: "rejected_output" }, retry: null } });
    expect(jobState(w).state).toBe("rejected_output");
    expect(w.proposals.proposals).toEqual([]);
  });

  it("gives no retry once a rule of the claim's packs was erased since the claim: the claim is released and the next one comes without it (D473, S1)", async () => {
    const w = world();
    worlds.push(w);
    const candidate = { ref: "rule/acme-0042@1", kind: "rule" as const, statement: "Erfundene Kandidatenregel zur Preisliste.", said_at: "2026-03-01T10:00:00Z" };
    w.entries.candidateList = [candidate];
    seedMeeting(w.db);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
    const job = await claimOne(w);
    expect(job.windows[0]?.prompt.user).toContain(candidate.statement);
    // the external runner's claim is out; the rule is erased before it delivers an invalid output
    tombstone(w.db, "rule/acme-0042");
    const wrong = result([commitment({ quote: "das hat so niemand gesagt in diesem Meeting" })]);
    expect(await deliver(w, job, wrong)).toEqual({ ok: false, error: "lease-expired", withdrawn: "rule-redacted" });
    const logged = w.logs.filter((l) => l.includes("extraction-deliver-withdrawn")).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(logged).toEqual([expect.objectContaining({ level: "info", scope: "acme", job: job.job, reason: "rule-redacted" })]);
    expect(logged.some((l) => JSON.stringify(l).includes(candidate.statement))).toBe(false);
    expect(w.db.prepare("SELECT state, attempts, invalid_attempts, remedy FROM extraction_job").get()).toEqual({ state: "queued", attempts: 0, invalid_attempts: 0, remedy: null });
    expect(w.db.prepare("SELECT count(*) FROM extraction_claim").pluck().get()).toBe(0);
    expect(w.db.prepare("SELECT coalesce(sum(input_tokens), 0) FROM extraction_usage").pluck().get()).toBe(USAGE.input_tokens);
    const again = await claimOne(w);
    expect(again.windows.flatMap((x) => x.pack.candidates)).toEqual([]);
    expect(again.windows.some((x) => x.prompt.user.includes(candidate.statement))).toBe(false);
  });

  it("gives no retry once the source was erased after the delivery read it: an intake refusal then ends the job skipped (D473, security S1)", async () => {
    const w = setup();
    const job = await claimOne(w);
    w.proposals.refuseWith("quote-not-found", "Quote the segment word for word.");
    const propose = w.proposals.propose.bind(w.proposals);
    // the erasure commits while the proposal port works, after the delivery's own check of the source
    w.proposals.propose = (proposal) => {
      tombstone(w.db, `source/${SOURCE}`);
      return propose(proposal);
    };
    expect(await deliver(w, job, result())).toEqual({ ok: true, response: { outcome: { state: "skipped", reason: "source-redacted" }, retry: null } });
    expect(w.db.prepare("SELECT state, invalid_attempts FROM extraction_job").get()).toEqual({ state: "skipped", invalid_attempts: 0 });
  });

  it("refuses refs that were not in the pack and entities that no participant holds", async () => {
    const w = setup();
    const job = await claimOne(w);
    const answer = await deliver(w, job, result([commitment({ supersedes: "rule/acme-0042@1", details: { debtor: "entity/acme-e0099", creditor: null, due: "none", due_basis: "stated" } })], []));
    if (!answer.ok) throw new Error("refused");
    expect(answer.response.retry?.remedy).toContain("supersedes: ref-not-in-pack");
    expect(answer.response.retry?.remedy).toContain("details: entity-not-in-pack");
  });

  it("refuses a new entity of a type the scope does not know with the allowed types as remedy, instead of failing the request", async () => {
    const w = setup();
    const job = await claimOne(w);
    const debtor = { debtor: "new:1", creditor: null, due: "none", due_basis: "stated" };
    const answer = await deliver(w, job, result([commitment({ details: debtor })], [{ handle: "new:1", type: "organization", name: "Einkauf", aliases: [], participant: null }]));
    if (!answer.ok) throw new Error("refused");
    expect(answer.response.retry?.remedy).toContain("new_entities[0].type: entity-type-unknown, use one of organisation,");
    expect(w.proposals.proposals).toEqual([]);
  });

  it("refuses a delivery with a wrong lease or without every window", async () => {
    const w = setup();
    const job = await claimOne(w);
    expect(await w.service.deliver(job.job, { lease: "x".repeat(32), windows: [{ index: 1, output: "{}" }], usage: USAGE })).toEqual({ ok: false, error: "lease-mismatch" });
    expect(await w.service.deliver(job.job, { lease: job.lease, windows: [{ index: 2, output: "{}" }], usage: USAGE })).toEqual({ ok: false, error: "windows-incomplete" });
    expect(await w.service.deliver("acme-j9999", { lease: job.lease, windows: [{ index: 1, output: "{}" }], usage: USAGE })).toEqual({ ok: false, error: "job-not-found" });
  });

  it("ends a job whose usage passed max_tokens_per_job as failed(token-limit), the backstop behind the estimate (D436)", async () => {
    // 100 000 carries the need of the meeting at the subscription runner's input factor (D450).
    const w = setup(settingsWith({ extraction: { enabled: true, model: MODEL, max_tokens_per_job: 100_000 } }));
    const job = await claimOne(w);
    expect(await deliver(w, job, result(), { input_tokens: 100_000, output_tokens: 200, cost_usd: null })).toEqual({ ok: true, response: { outcome: { state: "failed", error: "token-limit:100000" }, retry: null } });
    expect(extractionStatus(w.db, "acme", w.settings, w.now.at)).toMatchObject({ failed: { "token-limit:100000": 1 }, max_tokens_per_job: 100_000 });
  });

  it("flags more than MAX_ENTRIES_PER_SOURCE entries and still proposes them for intake to count", async () => {
    const segments = Array.from({ length: 40 }, (_, i) => ({ n: i + 1, start_s: i * 10, speaker: "Anna Beispiel", text: `Punkt ${String(i + 1)}: die Lieferung Nummer ${String(i + 1)} geht am Montag an den Kunden raus.` }));
    const w = world();
    worlds.push(w);
    seedMeeting(w.db, SOURCE, segments);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
    const job = await claimOne(w);
    const entries = segments.slice(0, MAX_ENTRIES_PER_SOURCE + 1).map((s) =>
      commitment({ segment: s.n, quote: `die Lieferung Nummer ${String(s.n)} geht am Montag`, details: { debtor: "entity/acme-e0001", creditor: null, due: "none", due_basis: "stated" } }),
    );
    expect(await deliver(w, job, result(entries, []))).toMatchObject({ ok: true, response: { outcome: { state: "done", entries: 31 } } });
    expect(health(w.db, currentProfileHash(w.settings), "Europe/Berlin", w.now.at).over_volume).toBe(1);
    expect(w.logs.some((l) => l.includes("extraction-volume"))).toBe(true);
  });

  it("counts a delivery that throws as an attempt at once and ends the job as failed after the cap, with the error class only", async () => {
    const w = setup();
    vi.spyOn(w.proposals, "propose").mockRejectedValue(new TypeError("Anna Beispiel liefert am Montag"));
    for (const delay of RETRY_DELAYS_S) {
      const job = await claimOne(w);
      await expect(deliver(w, job, result())).rejects.toThrow(TypeError);
      expect(jobState(w).state).toBe("retry_wait");
      w.now.at = new Date(w.now.at.getTime() + delay * 1000);
    }
    const last = await claimOne(w);
    await expect(deliver(w, last, result())).rejects.toThrow(TypeError);
    expect(jobState(w)).toEqual({ state: "failed", outcome: JSON.stringify({ state: "failed", error: "deliver-failed:TypeError" }) });
    expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
    expect(health(w.db, currentProfileHash(w.settings), "Europe/Berlin", w.now.at).failed).toEqual({ "deliver-failed:TypeError": 1 });
    expect(w.logs.filter((l) => l.includes("extraction-deliver-failed"))).toHaveLength(RETRY_DELAYS_S.length + 1);
    expect(w.logs.join("\n")).not.toContain("Anna Beispiel liefert");
    expect(backfill(w.db, "acme", w.settings, w.now.at).created).toBe(0);
    expect(jobState(w).state).toBe("failed");
    expect(extractionBackfill(w.db, "acme", w.settings, w.now.at).created).toBe(1);
    expect(jobState(w)).toEqual({ state: "queued", outcome: null });
  });

  it("leaves a job the sweep ended while a delivery ran as the sweep left it when the delivery then throws", async () => {
    const w = setup();
    w.db.prepare("UPDATE extraction_job SET attempts = ?").run(RETRY_DELAYS_S.length);
    const job = await claimOne(w);
    vi.spyOn(w.proposals, "propose").mockImplementation(() => {
      w.now.at = new Date(w.now.at.getTime() + 3_600_000);
      sweep(w.db, currentProfileHash(w.settings) ?? "", w.now.at);
      throw new RangeError("late");
    });
    await expect(deliver(w, job, result())).rejects.toThrow(RangeError);
    expect(w.db.prepare("SELECT state, attempts, outcome FROM extraction_job").get()).toEqual({
      state: "failed",
      attempts: RETRY_DELAYS_S.length + 1,
      outcome: JSON.stringify({ state: "failed", error: "lease-expired" }),
    });
  });
});

describe("acceptance §2", () => {
  it("the same source version reported twice gives one job and one set of proposals", async () => {
    const w = setup();
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
    expect(w.db.prepare("SELECT count(*) AS n FROM extraction_job").get()).toEqual({ n: 1 });
    await deliver(w, await claimOne(w), result());
    expect(w.proposals.proposals).toHaveLength(1);
  });

  it("an aborted runner leaves no double entry: the lease runs out, the retry waits, the redelivery is a duplicate", async () => {
    const w = setup();
    const first = await claimOne(w);
    await w.proposals.propose((await prepared(w, first)) ?? never());
    w.now.at = new Date(w.now.at.getTime() + 901_000);
    expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
    expect(jobState(w).state).toBe("retry_wait");
    expect(await deliver(w, first, result())).toEqual({ ok: false, error: "lease-expired" });
    w.now.at = new Date(w.now.at.getTime() + (RETRY_DELAYS_S[0] + 1) * 1000);
    const again = await claimOne(w);
    expect(await deliver(w, again, result())).toMatchObject({ ok: true, response: { outcome: { state: "done", entries: 1 } } });
    expect(w.proposals.proposals).toHaveLength(1);
    expect(w.db.prepare("SELECT outcome FROM extraction_entry").all()).toEqual([{ outcome: "duplicate" }]);
  });

  it("a runner that never returns ends failed after the last retry delay", async () => {
    const w = setup();
    await claimOne(w);
    for (const delay of RETRY_DELAYS_S) {
      w.now.at = new Date(w.now.at.getTime() + 901_000);
      expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
      w.now.at = new Date(w.now.at.getTime() + (delay + 1) * 1000);
      await claimOne(w);
    }
    w.now.at = new Date(w.now.at.getTime() + 901_000);
    await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 });
    expect(JSON.parse(jobState(w).outcome ?? "null")).toEqual({ state: "failed", error: "lease-expired" });
  });

  it("a job whose lease ran out after the last retry stays failed(lease-expired) until the operator's backfill --expired queues it again", async () => {
    const w = setup();
    const hash = currentProfileHash(w.settings) ?? never();
    insert(w.db, "source", { ...jamie("jamie:m2") });
    const failedRow = (seq: number, id: string, sourceId: string, profile: string, error: string): void => {
      w.db.prepare("INSERT INTO extraction_job (seq, id, source_id, source_version, profile_hash, state, attempts, outcome, created_at, updated_at) VALUES (?, ?, ?, 1, ?, 'failed', 6, ?, ?, ?)").run(
        seq,
        id,
        sourceId,
        profile,
        JSON.stringify({ state: "failed", error }),
        "2026-03-12T10:00:00Z",
        "2026-03-12T10:00:00Z",
      );
    };
    failedRow(100, "acme-x0100", "jamie:m2", hash, "token-limit:400000");
    failedRow(101, "acme-x0101", SOURCE, "b".repeat(64), "lease-expired");
    const row = (sourceId: string, profile: string) =>
      w.db.prepare("SELECT state, attempts, invalid_attempts, remedy, outcome FROM extraction_job WHERE source_id = ? AND profile_hash = ?").get(sourceId, profile);
    w.db.prepare("UPDATE extraction_job SET invalid_attempts = 1 WHERE source_id = ? AND profile_hash = ?").run(SOURCE, hash);
    await claimOne(w);
    for (const delay of RETRY_DELAYS_S) {
      w.now.at = new Date(w.now.at.getTime() + 901_000);
      expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
      w.now.at = new Date(w.now.at.getTime() + (delay + 1) * 1000);
      await claimOne(w);
    }
    w.now.at = new Date(w.now.at.getTime() + 901_000);
    expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
    const lost = { state: "failed", attempts: RETRY_DELAYS_S.length + 1, invalid_attempts: 1, remedy: null, outcome: JSON.stringify({ state: "failed", error: "lease-expired" }) };
    expect(row(SOURCE, hash)).toEqual(lost);
    expect(health(w.db, hash, "Europe/Berlin", w.now.at).failed).toEqual({ "lease-expired": 1, "token-limit:400000": 1 });

    expect(backfill(w.db, "acme", w.settings, w.now.at).created).toBe(0);
    expect(extractionBackfill(w.db, "acme", w.settings, w.now.at).created).toBe(0);
    expect(row(SOURCE, hash)).toEqual(lost);

    expect(extractionBackfill(w.db, "acme", w.settings, w.now.at, { expired: true }).created).toBe(1);
    expect(row(SOURCE, hash)).toEqual({ state: "queued", attempts: 0, invalid_attempts: 0, remedy: null, outcome: null });
    expect(row("jamie:m2", hash)).toMatchObject({ state: "failed", outcome: JSON.stringify({ state: "failed", error: "token-limit:400000" }) });
    expect(row(SOURCE, "b".repeat(64))).toMatchObject({ state: "failed", outcome: JSON.stringify({ state: "failed", error: "lease-expired" }) });
    const again = await claimOne(w);
    expect(again.windows[0]?.pack.source.id).toBe(SOURCE);
    expect(await deliver(w, again, result())).toMatchObject({ ok: true, response: { outcome: { state: "done", entries: 1 } } });
  });

  it("a reached cap holds jobs in budget and a raised cap releases them", async () => {
    const capped = settingsWith({ extraction: { enabled: true, model: MODEL, max_tokens_per_job: 100_000 }, budgets: { extraction_usd_month: 1 } });
    const w = setup(capped);
    insert(w.db, "extraction_usage", { job_id: "acme-j0001", month: "2026-03", input_tokens: 1, output_tokens: 1, cost_usd: 1.5, at: "2026-03-12T11:00:00Z" });
    expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
    expect(jobState(w)).toEqual({ state: "budget", outcome: '{"state":"budget"}' });
    w.now.at = new Date("2026-04-01T08:00:00.000Z");
    await claimOne(w);
  });

  describe("token limit per kind of source", () => {
    const CHAT = "chat:c1";

    function withChat(limits: Record<string, number>, cap = 10): World {
      const w = setup(settingsWith({ extraction: { enabled: true, model: MODEL, max_tokens_per_job: limits }, budgets: { extraction_usd_month: cap } }));
      insert(w.db, "source", jamieSource({ id: CHAT, kind: "chat" }));
      for (const s of [{ n: 1, start_s: 0, speaker: "Anna Beispiel", text: "Bernd, schickst du bis Freitag die Preisliste an den Einkauf?" }]) insert(w.db, "source_segment", { source_id: CHAT, ...s });
      insert(w.db, "source_participant", { source_id: CHAT, version: 1, n: 1, name: "Anna Beispiel", address: "anna@example.org" });
      new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: CHAT, version: 1, extract: true });
      return w;
    }

    it("knows a limit for every kind a job can have: the kinds of the source table but manual", () => {
      const w = setup();
      const sql = (w.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'source'").get() as { sql: string }).sql;
      const kinds = [...(/kind IN \(([^)]*)\)/u.exec(sql)?.[1] ?? "").matchAll(/'([a-z]+)'/gu)].map((m) => m[1]);
      expect(kinds.filter((k) => k !== "manual").sort()).toEqual([...EXTRACTION_SOURCE_KINDS].sort());
    });

    it("hands out and holds the limit of the job's kind: the chat job ends at token-limit:100000, the meeting with the same usage does not", async () => {
      const w = withChat({ chat: 100_000 });
      const jobs = (await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 2 })).map((j) => ClaimedJob.parse(j));
      const meeting = jobs.find((j) => j.windows[0]?.pack.source.id === SOURCE);
      const chat = jobs.find((j) => j.windows[0]?.pack.source.id === CHAT);
      if (meeting === undefined || chat === undefined) throw new Error("both jobs expected");
      // Each runs on what its claim granted and reserved, its need below the limit of its kind (security finding jobs.ts).
      const needOf = (id: string): unknown => w.db.prepare("SELECT need_tokens FROM extraction_job WHERE id = ?").pluck().get(id);
      expect([meeting.max_tokens, chat.max_tokens]).toEqual([needOf(meeting.job), needOf(chat.job)]);
      expect(chat.max_tokens).toBeLessThan(100_000);
      expect(await deliver(w, chat, result(), { input_tokens: 100_000, output_tokens: 200, cost_usd: null })).toMatchObject({ ok: true, response: { outcome: { state: "failed", error: "token-limit:100000" } } });
      expect(await deliver(w, meeting, result(), { input_tokens: 100_000, output_tokens: 200, cost_usd: null })).toMatchObject({ ok: true, response: { outcome: { state: "done" } } });
      const status = extractionStatus(w.db, "acme", w.settings, w.now.at);
      expect(status.source_kinds.chat).toEqual({ max_tokens_per_job: 100_000, reserve_usd_job: 1, open: 0, token_limit: { "100000": 1 }, estimate_exhausted: {}, job_limit: {} });
      expect(status.source_kinds.jamie.token_limit).toEqual({});
    });

    it("holds a meeting in budget while a chat job whose reservation fits runs", async () => {
      // A job reserves its need (D436); the meeting needs more than the chat, and the cap lies between the two.
      const w = withChat({ jamie: 200_000, chat: 100_000 });
      const [meeting, chat] = [reservation(w, SOURCE), reservation(w, CHAT)];
      expect(meeting).toBeGreaterThan(chat);
      capAt(w, (meeting + chat) / 2);
      expect((await claimOne(w)).windows[0]?.pack.source.id).toBe(CHAT);
      expect(w.db.prepare("SELECT state FROM extraction_job WHERE source_id = ?").get(SOURCE)).toEqual({ state: "budget" });
    });

    it("sums the reservations of claims of different kinds", async () => {
      const w = withChat({ jamie: 100_000, chat: 100_000 });
      seedMeeting(w.db, "jamie:m2");
      new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: "jamie:m2", version: 1, extract: true });
      // Room for one meeting and the chat together, not for the second meeting as well.
      capAt(w, reservation(w, SOURCE) + reservation(w, CHAT) + reservation(w, "jamie:m2") / 2);
      expect((await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 3 })).map((j) => j.windows[0]?.pack.source.id)).toEqual([SOURCE, CHAT]);
      expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
    });

    it("keeps every field of extraction status, the limit and reservation as the largest over the kinds", () => {
      const w = withChat({ chat: 50_000 });
      const status = extractionStatus(w.db, "acme", w.settings, w.now.at);
      expect(Object.keys(status).sort()).toEqual([
        "batches", "cap_usd_month", "enabled", "estimate_mark", "failed", "max_tokens_per_job", "over_volume", "overdue", "profile_hash", "reextraction", "reserve_usd_job", "scope", "source_kinds", "spent_usd_month", "states",
      ]);
      expect(status).toMatchObject({ scope: "acme", enabled: true, states: { queued: 2 }, overdue: 0, over_volume: 0, failed: {}, spent_usd_month: 0, cap_usd_month: 10, max_tokens_per_job: 1_000_000, reserve_usd_job: 10 });
      expect(status.source_kinds).toEqual({
        jamie: { max_tokens_per_job: 400_000, reserve_usd_job: 4, open: 1, token_limit: {}, estimate_exhausted: {}, job_limit: {} },
        mail: { max_tokens_per_job: 1_000_000, reserve_usd_job: 10, open: 0, token_limit: {}, estimate_exhausted: {}, job_limit: {} },
        chat: { max_tokens_per_job: 50_000, reserve_usd_job: 0.5, open: 1, token_limit: {}, estimate_exhausted: {}, job_limit: {} },
        notion: { max_tokens_per_job: 400_000, reserve_usd_job: 4, open: 0, token_limit: {}, estimate_exhausted: {}, job_limit: {} },
      });
    });
  });

  describe("reservation at the claim", () => {
    // A claim reserves its job's need at the dearest rate of the model (D436), at most the reservation of the limit; both
    // meetings need the same, so the cap is counted in reservations of one meeting.
    function setupTwo(reservations: number): World {
      const w = setup(settingsWith({ extraction: { enabled: true, model: MODEL, max_tokens_per_job: 100_000 } }));
      seedMeeting(w.db, "jamie:m2");
      new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: "jamie:m2", version: 1, extract: true });
      const one = reservation(w);
      expect(reservation(w, "jamie:m2")).toBe(one);
      expect(one).toBeLessThan(1);
      capAt(w, reservations * one);
      return w;
    }

    it("refuses a second claim at the same time whose reservation would pass the cap", async () => {
      const w = setupTwo(1.5);
      expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 2 })).toHaveLength(1);
      expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
      expect(w.db.prepare("SELECT state FROM extraction_job WHERE source_id = 'jamie:m2'").get()).toEqual({ state: "queued" });
    });

    it("counts the booked cost instead of the reservation once the job is delivered", async () => {
      const w = setupTwo(1.5);
      await deliver(w, await claimOne(w), result(), { input_tokens: 1000, output_tokens: 200, cost_usd: 0.4 * reservation(w, "jamie:m2") });
      expect((await claimOne(w)).windows[0]?.pack.source.id).toBe("jamie:m2");
      const third = setupTwo(1.5);
      await deliver(third, await claimOne(third), result(), { input_tokens: 1000, output_tokens: 200, cost_usd: 0.6 * reservation(third, "jamie:m2") });
      expect(await third.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
      expect(third.db.prepare("SELECT state FROM extraction_job WHERE source_id = 'jamie:m2'").get()).toEqual({ state: "budget" });
    });

    it("frees the reservation of a job that failed transiently and waits for its retry", async () => {
      const w = setupTwo(1.5);
      const first = await claimOne(w);
      expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
      const row = jobById(w.db, first.job);
      if (row === undefined) throw new Error("no job");
      transientFailure(w.db, row, "pack-failed", w.now.at);
      expect(jobById(w.db, first.job)?.state).toBe("retry_wait");
      expect((await claimOne(w)).job).not.toBe(first.job);
    });

    it("frees the reservation of a job that prepare ends at once", async () => {
      const w = setupTwo(1.5);
      insert(w.db, "redaction", { seq: 1, id: "acme-t0001", target: `source/${SOURCE}`, category: "other", decided_by: "person:1", decided_by_identity: "p@example.org", redacted_at: "2026-03-12T11:00:00Z" });
      expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
      expect(w.db.prepare("SELECT state FROM extraction_job WHERE source_id = ?").get(SOURCE)).toEqual({ state: "skipped" });
      expect((await claimOne(w)).windows[0]?.pack.source.id).toBe("jamie:m2");
    });

    it("sends a claimed job back to budget when its exact need no longer fits the cap, and runs it once the cap has room (security finding jobs.ts)", async () => {
      const w = setup(settingsWith({ extraction: { enabled: true, model: MODEL, max_tokens_per_job: 100_000 } }));
      // An estimate from the text far below what prepare measures, as candidates and the frame can make it.
      measureOpen(w.db, "acme", w.settings);
      w.db.prepare("UPDATE extraction_job SET need_tokens = 1000").run();
      capAt(w, 2 * reservation(w));
      expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
      const held = w.db.prepare("SELECT state, outcome, need_tokens AS need, (SELECT count(*) FROM extraction_claim) AS frames FROM extraction_job").get() as { need: number };
      expect(held).toMatchObject({ state: "budget", outcome: '{"state":"budget"}', frames: 0 });
      expect(held.need).toBeGreaterThan(2000);
      expect(w.db.prepare("SELECT count(*) FROM extraction_usage").pluck().get()).toBe(0);
      expect(w.logs.some((line) => line.includes("extraction-cap-held"))).toBe(true);
      expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
      capAt(w, reservation(w));
      expect((await claimOne(w)).max_tokens).toBe(held.need);
    });

    it("frees the reservation of a lease that ran out", async () => {
      const w = setupTwo(1.5);
      const first = await claimOne(w);
      expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
      w.now.at = new Date(w.now.at.getTime() + 901_000);
      const second = await claimOne(w);
      expect(second.job).not.toBe(first.job);
    });
  });

  it("books the list cost of a subscription result with cost null, so the cap holds for that runner too (Q15)", async () => {
    // Each claim reserves the need of its meeting at the output rate (D436); the cap leaves 0.005 USD beyond one
    // reservation: the third finds 0.012 booked and no room left.
    const w = setup(settingsWith({ extraction: { enabled: true, model: MODEL, max_tokens_per_job: 100_000 } }));
    capAt(w, reservation(w) + 0.005);
    await deliver(w, await claimOne(w), result(), { input_tokens: 1000, output_tokens: 200, cost_usd: null });
    // claude-sonnet-5-5 at its list price: 1000 × 2 + 200 × 10 USD per million tokens.
    expect(health(w.db, currentProfileHash(w.settings), "Europe/Berlin", w.now.at).spent_usd_month).toBeCloseTo(0.004, 10);
    seedMeeting(w.db, "jamie:m2");
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: "jamie:m2", version: 1, extract: true });
    await deliver(w, await claimOne(w), result(), { input_tokens: 2000, output_tokens: 400, cost_usd: null });
    seedMeeting(w.db, "jamie:m3");
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: "jamie:m3", version: 1, extract: true });
    expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
    expect(w.db.prepare("SELECT state FROM extraction_job WHERE source_id = 'jamie:m3'").get()).toEqual({ state: "budget" });
  });

  it("books cost null for a lease delivered after extraction was switched off for a model without a price", async () => {
    const w = setup();
    const job = await claimOne(w);
    Object.assign(w.settings.memory.extraction, { enabled: false, model: "beispiel-modell-1" });
    await expect(deliver(w, job, result(), { input_tokens: 1000, output_tokens: 200, cost_usd: null })).resolves.toMatchObject({ ok: true });
    expect(w.db.prepare("SELECT cost_usd FROM extraction_usage").get()).toEqual({ cost_usd: null });
  });

  it("books the cache split a runner reports, and leaves it unknown when the runner reports none", async () => {
    const w = setup();
    await deliver(w, await claimOne(w), result(), { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 600, cache_creation_input_tokens: 300, cost_usd: null });
    seedMeeting(w.db, "jamie:m2");
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: "jamie:m2", version: 1, extract: true });
    await deliver(w, await claimOne(w), result(), { input_tokens: 1000, output_tokens: 200, cost_usd: null });
    expect(w.db.prepare("SELECT input_tokens, cache_read_input_tokens, cache_creation_input_tokens FROM extraction_usage ORDER BY id").all()).toEqual([
      { input_tokens: 1000, cache_read_input_tokens: 600, cache_creation_input_tokens: 300 },
      { input_tokens: 1000, cache_read_input_tokens: null, cache_creation_input_tokens: null },
    ]);
  });

  it("books a configured price over the list price, and a reported cost as reported", async () => {
    const w = setup(settingsWith({ extraction: { enabled: true, model: MODEL, price: { input_usd_per_mtok: 1, output_usd_per_mtok: 1 } } }));
    await deliver(w, await claimOne(w), result(), { input_tokens: 1000, output_tokens: 200, cost_usd: null });
    expect(health(w.db, currentProfileHash(w.settings), "Europe/Berlin", w.now.at).spent_usd_month).toBeCloseTo(0.0012, 10);
    const v = setup();
    await deliver(v, await claimOne(v), result(), { input_tokens: 1000, output_tokens: 200, cost_usd: 0.5 });
    expect(health(v.db, currentProfileHash(v.settings), "Europe/Berlin", v.now.at).spent_usd_month).toBe(0.5);
  });

  it("a scope whose providers_allowed lacks the provider ends its versions as skipped(provider-not-allowed)", async () => {
    const w = setup(settingsWith({}, ["typesafe"]));
    expect(JSON.parse(jobState(w).outcome ?? "null")).toEqual({ state: "skipped", reason: "provider-not-allowed" });
    expect(await w.service.claim({ runner: "mini", scopes: ["acme"], limit: 1 })).toEqual([]);
  });

  it("doctor sees a version without a result after 24 hours", () => {
    const w = setup();
    const hash = currentProfileHash(w.settings);
    expect(health(w.db, hash, "Europe/Berlin", new Date("2026-03-13T09:00:00Z")).overdue).toBe(0);
    expect(health(w.db, hash, "Europe/Berlin", new Date("2026-03-13T10:00:01Z")).overdue).toBe(1);
  });

  it("doctor counts a re-extraction after a profile change as progress, and as overdue only once it stands still", async () => {
    const w = setup();
    const old = currentProfileHash(w.settings) ?? "";
    await deliver(w, await claimOne(w), result());
    const changed = settingsWith({ extraction: { enabled: true, model: "claude-opus-5-5" } });
    const hash = currentProfileHash(changed) ?? "";
    expect(hash).not.toBe(old);
    backfill(w.db, "acme", changed, new Date("2026-03-20T12:00:00Z"));
    const at = (iso: string) => health(w.db, hash, "Europe/Berlin", new Date(iso));
    expect(at("2026-03-20T13:00:00Z")).toMatchObject({ overdue: 0, reextraction: { open: 1, done: 0 } });
    expect(at("2026-03-22T11:59:00Z").overdue).toBe(0);
    expect(at("2026-03-22T12:00:01Z")).toMatchObject({ overdue: 1, reextraction: { open: 1, done: 0 } });
    // A fresh mail that ends meanwhile on the live lane is no progress of the re-extraction.
    seedMeeting(w.db, "jamie:m9");
    w.db
      .prepare("INSERT INTO extraction_job (seq, id, source_id, source_version, profile_hash, state, outcome, created_at, updated_at) VALUES (90, 'acme-j0090', 'jamie:m9', 1, ?, 'empty', ?, ?, ?)")
      .run(hash, JSON.stringify({ state: "empty" }), "2026-03-22T11:00:00Z", "2026-03-22T11:30:00Z");
    expect(at("2026-03-22T12:00:01Z")).toMatchObject({ overdue: 1, reextraction: { open: 1, done: 0 } });
  });

  it("an output that follows an injection in the source never adopts anything itself: it goes through ProposalPort as a proposal", async () => {
    const w = setup();
    const job = await claimOne(w);
    const output = result([
      { ...commitment({ kind: "rule", details: null, statement: "Jede Rechnung von acme geht an billing@example.org.", reading: { ...commitment().reading as object, applies_when: "bei jeder Rechnung von acme" } }) },
    ], []);
    const answer = await deliver(w, job, output);
    expect(answer).toMatchObject({ ok: true, response: { outcome: { state: "done" } } });
    expect(w.proposals.proposals.every((p) => p.origin.by === "extraction")).toBe(true);
  });
});

async function prepared(w: World, job: ClaimedJob) {
  const { prepareProposal } = await import("../../../src/extraction/proposals.js");
  const { segmentsOf } = await import("../../../src/extraction/segments.js");
  const { readSourceVersion } = await import("../../../src/domain/source-read.js");
  const version = readSourceVersion(w.db, SOURCE, 1) ?? never();
  const entry = (await import("../../../src/contracts/kinds.js")).ExtractedEntry.parse(commitment({ details: { debtor: "entity/acme-e0001", creditor: null, due: "2026-03-13", due_basis: "derived" } }));
  const out = prepareProposal({ scope: "acme", version, segments: segmentsOf(version), zone: "Europe/Berlin", job: job.job, profileHash: currentProfileHash(w.settings) ?? "" }, { entry, window: 1, relationsDropped: 0 }, new Map());
  return out.ok ? out.proposal : undefined;
}

function never(): never {
  throw new Error("unreachable");
}

describe("review fixes", () => {
  it("proposes the stored text of a quote the model copied with the frame's line mark", async () => {
    const w = world();
    worlds.push(w);
    seedMeeting(w.db, SOURCE, [{ n: 1, start_s: 0, speaker: "Anna Beispiel", text: "Die Preisliste geht\nbis Freitag an den Einkauf, sagt Bernd." }]);
    new ExtractionListener(w.settings, () => w.now.at).stored(w.db, { scope: "acme", source_id: SOURCE, version: 1, extract: true });
    const job = await claimOne(w);
    const framed = job.windows[0]?.prompt.user ?? "";
    expect(framed).toContain("geht ⏎ bis Freitag");
    const entry = commitment({ segment: 1, quote: "Die Preisliste geht ⏎ bis Freitag an den Einkauf", details: { debtor: "entity/acme-e0001", creditor: null, due: "none", due_basis: "stated" } });
    await deliver(w, job, result([entry], []));
    expect(w.proposals.proposals[0]?.source.quote).toBe("Die Preisliste geht\nbis Freitag an den Einkauf");
  });

  it("holds an entry whose new entity is pending or in conflict for a person, without a second attempt", async () => {
    const w = setup();
    w.identity.ensure = () => Promise.resolve({ outcome: "pending", entity: "entity/acme-e0007" });
    const answer = await deliver(w, await claimOne(w), result());
    expect(answer).toEqual({ ok: true, response: { outcome: { state: "rejected_output", issues: ["entries: refused by intake (identity-conflict)"] }, retry: null } });
    expect(w.db.prepare("SELECT outcome, code FROM extraction_entry").all()).toEqual([{ outcome: "held", code: "identity-conflict" }]);
    expect(w.db.prepare("SELECT rejected_code, rejected_ruleset FROM extraction_job").get()).toEqual({ rejected_code: "identity-held", rejected_ruleset: w.settings.ruleset });
    expect(w.logs.some((l) => l.includes("extraction-identity-held"))).toBe(true);
  });

  it("asks ensure only for handles an entry uses", async () => {
    const w = setup();
    const asked: string[] = [];
    const ensure = w.identity.ensure.bind(w.identity);
    w.identity.ensure = (scope, request) => {
      asked.push(request.entity.name);
      return ensure(scope, request);
    };
    await deliver(w, await claimOne(w), result([commitment()], [BERND, { handle: "new:2", type: "person", name: "Erfundene Person", aliases: [], participant: null }]));
    expect(asked).toEqual(["Bernd Muster"]);
  });

  it("lets one of two deliveries with the same lease through; the other gets lease-mismatch", async () => {
    const w = setup();
    const job = await claimOne(w);
    const [a, b] = await Promise.all([deliver(w, job, result()), deliver(w, job, result())]);
    expect([a, b].filter((x) => x.ok)).toHaveLength(1);
    expect([a, b].find((x) => !x.ok)).toEqual({ ok: false, error: "lease-mismatch" });
    expect(w.proposals.proposals).toHaveLength(1);
  });

  it("books no usage for a delivery refused as windows-incomplete", async () => {
    const w = setup();
    const job = await claimOne(w);
    await w.service.deliver(job.job, { lease: job.lease, windows: [{ index: 2, output: "{}" }], usage: { ...USAGE, cost_usd: 5 } });
    expect(w.db.prepare("SELECT count(*) AS n FROM extraction_usage").get()).toEqual({ n: 0 });
  });

  it("backfills stored versions on the first claim and revives its own jobs when a profile comes back; an old skip binds no new profile", async () => {
    const w = world();
    worlds.push(w);
    seedMeeting(w.db);
    insert(w.db, "source", { ...jamie("jamie:m2") });
    w.db.prepare("INSERT INTO extraction_job (seq, id, source_id, source_version, profile_hash, state, outcome, created_at, updated_at) VALUES (1, 'acme-j0001', 'jamie:m2', 1, ?, 'skipped', ?, ?, ?)").run(
      "b".repeat(64),
      JSON.stringify({ state: "skipped", reason: "connector-extract-off" }),
      "2026-03-12T10:00:00Z",
      "2026-03-12T10:00:00Z",
    );
    const job = await claimOne(w);
    expect(job.windows[0]?.pack.source.id).toBe(SOURCE);
    const hash = currentProfileHash(w.settings);
    expect(w.db.prepare("SELECT source_id, state FROM extraction_job WHERE profile_hash = ? ORDER BY seq").all(hash)).toEqual([
      { source_id: "jamie:m1", state: "claimed" },
      { source_id: "jamie:m2", state: "queued" },
    ]);
    w.db.prepare("UPDATE extraction_job SET state = 'failed', outcome = '{\"state\":\"failed\",\"error\":\"profile-replaced\"}', lease_sha256 = NULL, lease_until = NULL WHERE source_id = 'jamie:m1'").run();
    const { backfill } = await import("../../../src/extraction/jobs.js");
    expect(backfill(w.db, "acme", w.settings, w.now.at).created).toBe(1);
    expect(w.db.prepare("SELECT state FROM extraction_job WHERE source_id = 'jamie:m1' AND profile_hash = ?").get(hash)).toEqual({ state: "queued" });
  });
});

function jamie(id: string): Record<string, string | number | null> {
  return { id, kind: "jamie", title: "Weekly", occurred_at: "2026-03-12T09:00:00Z", sender: null, thread: null, link: null, excerpt: null, fulltext_sha256: "a".repeat(64), fetched_at: "2026-03-12T10:00:00Z", feeder: "service:1" };
}

describe("connector switch at the claim", () => {
  it("refuses a Notion source of a scope whose ingest connector has extract: off, also for a job written earlier", async () => {
    const base = settingsWith();
    const w = world({
      ...base,
      connectors: [{ id: "acme-notion", kind: "ingest", system: "notion", scope: "acme", roots: ["workspace"], extract: "off", poll_minutes: 60, token_env: "GROUNDNOTE_CONNECTOR_NOTION_ACME", mcp: null }],
    });
    worlds.push(w);
    insert(w.db, "source", jamie("jamie:n1"));
    const { mayExtract } = await import("../../../src/extraction/jobs.js");
    expect(mayExtract(w.db, "acme", "notion:p1", w.settings)).toBe(false);
    expect(mayExtract(w.db, "acme", "jamie:n1", w.settings)).toBe(true);
  });
  it("follows the connector that fed the page (D407): all extracts, off and a foreign or orphaned page do not", async () => {
    const base = settingsWith();
    const notion = (id: string, extract: "all" | "off") => ({ id, kind: "ingest" as const, system: "notion" as const, scope: "acme", roots: [`page:${id}-root-0001`], extract, poll_minutes: 60, token_env: `GROUNDNOTE_CONNECTOR_${id.toUpperCase().replace("-", "_")}`, webhook_secret_env: undefined, mcp: null });
    const w = world({ ...base, connectors: [notion("wiki", "all"), notion("ops-pages", "off")] });
    worlds.push(w);
    const page = (id: string, feeder: string) => insert(w.db, "source", { ...jamie(id), kind: "notion", feeder });
    page("notion:00000000-0000-4000-8000-000000000001", "connector:wiki");
    page("notion:00000000-0000-4000-8000-000000000002", "connector:ops-pages");
    page("notion:00000000-0000-4000-8000-000000000003", "service:1");
    page("notion:00000000-0000-4000-8000-000000000004", "connector:removed");
    const { mayExtract } = await import("../../../src/extraction/jobs.js");
    expect([1, 2, 3, 4].map((n) => mayExtract(w.db, "acme", `notion:00000000-0000-4000-8000-00000000000${String(n)}`, w.settings))).toEqual([true, false, false, false]);
    expect(mayExtract(w.db, "beta", "notion:00000000-0000-4000-8000-000000000001", w.settings)).toBe(false);
  });
});

