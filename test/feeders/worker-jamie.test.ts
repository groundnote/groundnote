import { tombstone as bury } from "../support/redaction.js";
import { NO_SOURCE_LIMITS } from "../../src/domain/source-schemas.js";
import { checkFeeders } from "../../src/ops/doctor/feeder-checks.js";
import { FeedersStatus } from "../../src/ops/schemas.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { feederSecrets } from "../../src/config/feeders.js";
import { parseConfig } from "../../src/config/file.js";
import { ScopeLockedError } from "../../src/db/scope-store.js";
import { storeAndRefresh } from "../../src/decision/policy/source-refresh.js";
import { searchSettings } from "../../src/domain/rules.js";
import { latestSourceVersion, sourceOwner } from "../../src/domain/source-read.js";
import { buildJamieRequest, JamieMeeting } from "../../src/feeders/jamie-transcript.js";
import { CATCH_UP_AUTH, CATCH_UP_FAILED, enqueueJob, FeederCounters, purgeFinalJobs, recordFinding, refusedFinding, routeChangedFinding, watchConflictFinding, watchFailedFinding } from "../../src/feeders/ops-tables.js";
import { feederWorker, type FeederWorker } from "../../src/feeders/worker.js";
import { jsonLogger } from "../../src/log.js";
import { validConfig } from "../support/config.js";
import { closeStores, openStores, tempDir, type Stores } from "../support/db.js";
import { API_KEY, FEEDER_ENV, fakeJamie, jamieFeeder, json, listAnswer, MEETING_ID, meetingAnswer, WEBHOOK_SECRET, type FakeJamie } from "../support/feeders.js";

const START = new Date("2026-11-05T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SOURCE = `jamie:${MEETING_ID}`;
const FINGERPRINT = { start_time: "2026-11-05T09:00:00.000Z", user_id: "user-1" };

interface Job {
  seq: number;
  dedupe: string;
  state: string;
  code: string | null;
  attempts: number;
  next_try: string | null;
  scope: string | null;
  source_id: string | null;
  locator: string;
}

interface Watch {
  scope: string;
  source_id: string;
  external_id: string;
  next_check: string | null;
  step: number;
  last_sha: string;
  deleted_at: string | null;
  failures: number;
}

interface Harness {
  stores: Stores;
  fake: FakeJamie;
  worker: FeederWorker;
  logs: string[];
  advance(ms: number): void;
  at(): Date;
  withConfig(feeder: Record<string, unknown>): void;
  job(dedupe?: string): Job;
  jobs(): Job[];
  watch(): Watch | undefined;
  deliver(dedupe?: string): void;
  count(sql: string): number;
  answer(changes?: Record<string, unknown>): void;
  listOne(): void;
}

const open: Stores[] = [];
afterEach(() => {
  for (const stores of open.splice(0)) closeStores(stores);
});

function harness(feeder: Record<string, unknown> = jamieFeeder()): Harness {
  const stores = openStores(tempDir());
  open.push(stores);
  stores.scopes.create("acme");
  let now = START;
  const clock = (): Date => now;
  const logs: string[] = [];
  const log = jsonLogger((line) => logs.push(line), clock);
  const fake = fakeJamie();
  const build = (f: Record<string, unknown>): FeederWorker => {
    const config = parseConfig({ ...validConfig(), feeders: [f] });
    return feederWorker({ ops: stores.ops.db, scopes: stores.scopes, config, secrets: feederSecrets(config, FEEDER_ENV), counters: new FeederCounters(clock, log), fetch: fake.fetch, now: clock, release: undefined, log });
  };
  const jobs = (): Job[] => stores.ops.db.prepare("SELECT * FROM feeder_job ORDER BY seq").all() as Job[];
  const h: Harness = {
    stores,
    fake,
    logs,
    worker: build(feeder),
    advance: (ms) => {
      now = new Date(now.getTime() + ms);
    },
    at: clock,
    withConfig: (f) => {
      h.worker = build(f);
    },
    jobs,
    job: (dedupe = "delivery-1") => {
      const job = jobs().find((j) => j.dedupe === dedupe);
      if (job === undefined) throw new Error(`no job ${dedupe}`);
      return job;
    },
    watch: () => stores.ops.db.prepare("SELECT * FROM feeder_watch").get() as Watch | undefined,
    deliver: (dedupe = "delivery-1") => {
      enqueueJob(stores.ops.db, { feeder: "jamie-one", kind: "jamie-meeting", dedupe, locator: FINGERPRINT }, now);
    },
    count: (sql) => (stores.scopes.open("acme").prepare(sql).get() as { n: number }).n,
    answer: (changes = {}) => {
      fake.meeting(MEETING_ID, () => json(meetingAnswer(changes)));
    },
    listOne: () => {
      fake.list(() => json(listAnswer([{ id: MEETING_ID, startTime: FINGERPRINT.start_time, userId: FINGERPRINT.user_id }])));
    },
  };
  return h;
}

/** A delivered, listed meeting; stored by one tick, its watch at step 0. */
async function stored(feeder?: Record<string, unknown>): Promise<Harness> {
  const h = harness(feeder);
  h.listOne();
  h.answer();
  h.deliver();
  await h.worker.tick();
  expect(h.job().state).toBe("stored");
  return h;
}

/** A redacted id: what the store refuses for everybody, also for its owner. */
function tombstone(h: Harness): void {
  bury(h.stores.scopes.open("acme"), `source/${SOURCE}`);
}

const CORRECTED = { transcript: "Korrigierter Name\n\n###### 00:05 - 00:40\n\nBei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.\n\nBert Muster - Firma Muster\n\n###### 00:41 - 01:10\n\nDas machen wir ab sofort so, auch bei den Geheimwort-Transcript-Teilen." };

describe("jamie job: finding the meeting (§9.1)", () => {
  it("one hit: stores it as feeder:<id>, with its watch due in 2 h", async () => {
    const h = await stored();
    const db = h.stores.scopes.open("acme");
    expect(sourceOwner(db, SOURCE)).toEqual({ kind: "jamie", feeder: "feeder:jamie-one" });
    expect(h.job()).toMatchObject({ state: "stored", code: null, scope: "acme", source_id: SOURCE });
    expect(h.watch()).toMatchObject({ scope: "acme", source_id: SOURCE, external_id: MEETING_ID, step: 0, next_check: new Date(START.getTime() + 2 * HOUR).toISOString(), deleted_at: null });
    expect(h.fake.calls.map((c) => c.procedure)).toEqual(["meetings.list", "meetings.get"]);
    expect(h.fake.calls[0]?.input).toMatchObject({ startDate: FINGERPRINT.start_time });
  });

  it("compares the instant, not the text, and ignores another user", async () => {
    const h = harness();
    h.fake.list(() => json(listAnswer([{ id: "other", startTime: FINGERPRINT.start_time, userId: "user-2" }, { id: MEETING_ID, startTime: "2026-11-05T10:00:00+01:00", userId: "user-1" }])));
    h.answer();
    h.deliver();
    await h.worker.tick();
    expect(h.job().source_id).toBe(SOURCE);
  });

  it("no hit: waits every 10 min up to 24 h, then failed", async () => {
    const h = harness();
    h.fake.list(() => json(listAnswer([])));
    h.deliver();
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "waiting", code: "meeting-not-listed", next_try: new Date(START.getTime() + 10 * MINUTE).toISOString() });
    const calls = h.fake.calls.length;
    await h.worker.tick();
    expect(h.fake.calls).toHaveLength(calls);
    h.advance(DAY);
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "failed", code: "meeting-not-listed" });
  });

  it("more than one hit: ambiguous and final, the id never guessed, nothing fetched", async () => {
    const h = harness();
    h.fake.list(() => json(listAnswer([{ id: "a", startTime: FINGERPRINT.start_time, userId: "user-1" }, { id: "b", startTime: FINGERPRINT.start_time, userId: "user-1" }])));
    h.deliver();
    await h.worker.tick();
    expect(h.job().state).toBe("ambiguous");
    expect(h.fake.calls.map((c) => c.procedure)).toEqual(["meetings.list"]);
    h.advance(HOUR);
    await h.worker.tick();
    expect(h.fake.calls).toHaveLength(1);
  });
});

describe("jamie job: ready, empty, broken (§9.2)", () => {
  async function run(changes: Record<string, unknown>): Promise<Harness> {
    const h = harness();
    h.listOne();
    h.answer(changes);
    h.deliver();
    await h.worker.tick();
    return h;
  }

  it.each([
    ["summary null", { summary: null }],
    ["summary blank", { summary: { markdown: "  " } }],
  ])("not ready (%s): waits, and stores once it is ready", async (_name, changes) => {
    const h = await run(changes);
    expect(h.job()).toMatchObject({ state: "waiting", code: "meeting-not-ready", next_try: new Date(START.getTime() + 10 * MINUTE).toISOString(), locator: JSON.stringify({ meeting_id: MEETING_ID }) });
    expect(h.count("SELECT count(*) AS n FROM source")).toBe(0);
    h.answer();
    h.advance(10 * MINUTE);
    await h.worker.tick();
    expect(h.job().state).toBe("stored");
  });

  it("not ready after 24 h: empty if the transcript is blank, else failed", async () => {
    const blank = await run({ summary: null, transcript: "" });
    blank.advance(DAY);
    await blank.worker.tick();
    expect(blank.job().state).toBe("empty");
    const filled = await run({ summary: null });
    filled.advance(DAY);
    await filled.worker.tick();
    expect(filled.job()).toMatchObject({ state: "failed", code: "meeting-not-ready" });
  });

  it("finished with a blank transcript: empty, nothing stored, no watch", async () => {
    const h = await run({ transcript: " " });
    expect(h.job().state).toBe("empty");
    expect(h.count("SELECT count(*) AS n FROM source")).toBe(0);
    expect(h.watch()).toBeUndefined();
  });

  it("locked: waits like not ready, also with a blank transcript", async () => {
    const h = await run({ locked: true, transcript: "" });
    expect(h.job()).toMatchObject({ state: "waiting", code: "meeting-locked" });
  });

  it("a transcript that does not parse: parse-failed with the code, nothing stored", async () => {
    const h = await run({ transcript: "**Sarah**\nHi" });
    expect(h.job()).toMatchObject({ state: "parse-failed", code: "transcript-block" });
    expect(h.count("SELECT count(*) AS n FROM source")).toBe(0);
  });

  it("no title at all: parse-failed, meeting-no-title", async () => {
    const h = await run({ title: "", generatedTitle: null });
    expect(h.job()).toMatchObject({ state: "parse-failed", code: "meeting-no-title" });
  });

  it("what SourceRequest refuses, or an answer off the schema: failed, source-invalid", async () => {
    const h = await run({ user: { id: "user-1", email: "x".repeat(501) } });
    expect(h.job()).toMatchObject({ state: "failed", code: "source-invalid" });
    const off = harness();
    off.listOne();
    off.fake.meeting(MEETING_ID, () => json('{"result":{"data":{"json":{"id":"x"}}}}'));
    off.deliver();
    await off.worker.tick();
    expect(off.job()).toMatchObject({ state: "failed", code: "source-invalid" });
  });
});

describe("jamie job: the store's refusals", () => {
  it("an id another grant owns lands on the lane: foreign-copy, visible, no watch", async () => {
    const h = harness();
    h.listOne();
    h.answer();
    h.deliver();
    const built = buildJamieRequest(JamieMeeting.parse((JSON.parse(meetingAnswer()) as { result: { data: { json: unknown } } }).result.data.json), { scope: "acme", linkTemplate: undefined, limits: NO_SOURCE_LIMITS });
    if (!built.ok) throw new Error(built.code);
    const silent = jsonLogger(() => undefined);
    const stored1 = storeAndRefresh(h.stores.scopes.open("acme"), built.request, { feeder: "service:1", now: START, search: searchSettings(parseConfig(validConfig())), approval: undefined, release: undefined, agentEmails: new Set<string>(), log: silent });
    expect(stored1.ok).toBe(true);
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "foreign-copy", code: "duplicate-copy", source_id: SOURCE });
    expect(h.watch()).toBeUndefined();
    expect(h.logs.some((line) => line.includes('"event":"source-foreign-copy"'))).toBe(true);
  });

  it("a redacted id: conflict, source-conflict, no watch", async () => {
    const h = harness();
    h.listOne();
    h.answer();
    h.deliver();
    tombstone(h);
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "conflict", code: "source-conflict" });
    expect(h.watch()).toBeUndefined();
    expect(h.logs.join("\n")).not.toContain("Abstimmung");
  });
});

describe("jamie job: control characters and size (§6.1a)", () => {
  const jobCodes = (h: Harness): unknown => h.worker.status().feeders[0]?.job_codes;

  const DIRTY = "Anna\n\n###### 00:00 - 00:10\n\nGuten\u0001 Mor\fgen.";

  it("the labels of a meeting lose their invisible characters, counted, and a person stays a participant; the prose keeps them", async () => {
    const h = harness();
    h.listOne();
    h.deliver();
    h.answer({ title: "Wee\u202ekly", transcript: "An\u200bna\n\n###### 00:00 - 00:10\n\nKaffee\u200dhaus.", participants: [{ id: "1", name: "An\u200fna", email: "anna@example.org" }] });
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "stored", code: null });
    const db = h.stores.scopes.open("acme");
    expect(db.prepare("SELECT title FROM source").all()).toEqual([{ title: "Weekly" }]);
    expect(db.prepare("SELECT speaker, text FROM source_segment").all()).toEqual([{ speaker: "Anna", text: "Kaffee\u200dhaus." }]);
    expect(db.prepare("SELECT name FROM source_participant").all()).toEqual([{ name: "Anna" }]);
    expect(h.logs.filter((line) => line.includes("source-control-replaced")).map((line) => (JSON.parse(line) as { replaced: number }).replaced)).toEqual([3]);
  });

  it("a control character in the transcript becomes a space and is counted; a repeat writes no version", async () => {
    const h = harness();
    h.listOne();
    h.deliver();
    h.answer({ transcript: DIRTY });
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "stored", code: null });
    const db = h.stores.scopes.open("acme");
    expect(db.prepare("SELECT text FROM source_segment").all()).toEqual([{ text: "Guten  Mor gen." }]);
    expect(h.logs.filter((line) => line.includes("source-control-replaced")).map((line) => (JSON.parse(line) as { replaced: number }).replaced)).toEqual([2]);
    expect(h.logs.join("\n")).not.toContain("Guten");
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(h.count("SELECT count(*) AS n FROM source_version")).toBe(0);
  });

  it("a transcript of nothing but such characters is blank", async () => {
    const h = harness();
    h.listOne();
    h.deliver();
    h.answer({ transcript: "\u0000\f" });
    await h.worker.tick();
    expect(h.job().state).toBe("empty");
  });

  it("a correction over the limit leaves the version standing, visibly, until one can be stored", async () => {
    const h = await stored();
    h.answer({ transcript: `Anna\n\n###### 00:00 - 00:10\n\n${"Wort ".repeat(500_000)}` });
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(h.count("SELECT count(*) AS n FROM source_version")).toBe(0);
    expect(jobCodes(h)).toEqual([{ state: "failed", code: "source-too-large", count: 1 }]);
    h.answer();
    h.advance(22 * HOUR);
    await h.worker.tick();
    expect(jobCodes(h)).toEqual([]);
    expect(h.count("SELECT count(*) AS n FROM source_version")).toBe(0);
  });

  it("a list refused for the key fails feeders-auth, stays through further refusals, and the next list that answers clears it", async () => {
    const h = await stored();
    const auth = (): unknown => checkFeeders({ configured: [{ id: "jamie-one", kind: "jamie" }], missingSecrets: [], trustedProxy: true, status: FeedersStatus.parse(h.worker.status()), now: h.at() }).find((f) => f.id === "feeders-auth")?.status;
    expect(auth()).toBe("ok");
    h.fake.list(() => json("{}", 401));
    h.advance(6 * HOUR);
    await h.worker.tick();
    expect(auth()).toBe("fail");
    expect(jobCodes(h)).toEqual([{ state: "failed", code: "auth-failed", count: 1 }]);
    h.advance(11 * MINUTE);
    await h.worker.tick();
    expect(auth()).toBe("fail");
    expect(h.jobs().filter((j) => j.code === "auth-failed")).toHaveLength(1);
    h.fake.list(() => json(listAnswer([])));
    h.advance(11 * MINUTE);
    await h.worker.tick();
    expect(auth()).toBe("ok");
    expect(jobCodes(h)).toEqual([]);
  });

  it("another failure of the list is no auth failure: its own finding, until a list answers", async () => {
    const h = await stored();
    h.fake.list(() => json("{}", 503));
    h.advance(6 * HOUR);
    await h.worker.tick();
    expect(jobCodes(h)).toEqual([{ state: "failed", code: "upstream-unavailable", count: 1 }]);
    expect(h.job("catch-up-failed")).toMatchObject({ state: "failed", code: "upstream-unavailable" });
    h.fake.list(() => json("{}"));
    h.advance(10 * MINUTE);
    await h.worker.tick();
    expect(jobCodes(h)).toEqual([{ state: "failed", code: "source-invalid", count: 1 }]);
    h.listOne();
    h.advance(10 * MINUTE);
    await h.worker.tick();
    expect(jobCodes(h)).toEqual([]);
    expect(h.jobs().filter((j) => j.dedupe === "catch-up-failed")).toEqual([]);
  });

  it("a 429 on the list is no finding", async () => {
    const h = await stored();
    h.fake.list(() => json("{}", 429, { "retry-after": "60" }));
    h.advance(6 * HOUR);
    await h.worker.tick();
    expect(jobCodes(h)).toEqual([]);
  });
});

describe("jamie job: routing (§11)", () => {
  const ROUTED = { default_scope: undefined, routes: [{ tag: "Einkauf", scope: "acme" }] };

  it("uses the tag's scope", async () => {
    const h = await stored(jamieFeeder({ default_scope: "beta", routes: [{ tag: "Einkauf", scope: "acme" }] }));
    expect(h.job().scope).toBe("acme");
  });

  it("unrouted: nothing stored, a log without tag text, retried on the catch-up after a config change", async () => {
    const h = harness(jamieFeeder({ ...ROUTED, routes: [{ tag: "Lager", scope: "acme" }] }));
    h.listOne();
    h.answer();
    h.deliver();
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "unrouted", code: "no-route" });
    expect(h.count("SELECT count(*) AS n FROM source")).toBe(0);
    const log = h.logs.find((line) => line.includes('"event":"feeder-unrouted"'));
    expect(log).toContain('"reason":"no-route"');
    expect(h.logs.join("\n")).not.toContain("Einkauf");
    expect(h.worker.status().feeders[0]?.unrouted).toEqual([{ external_id: MEETING_ID, reason: "no-route", scopes: [], since: START.toISOString() }]);

    h.withConfig(jamieFeeder(ROUTED));
    await h.worker.tick();
    expect(h.job().state).toBe("unrouted");
    h.advance(6 * HOUR);
    await h.worker.tick();
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "stored", scope: "acme" });
  });

  it("ambiguous tags stay unrouted, also with a default", async () => {
    const h = harness(jamieFeeder({ default_scope: "acme", routes: [{ tag: "Einkauf", scope: "acme" }, { tag: "Lager", scope: "beta" }] }));
    h.listOne();
    h.answer({ tags: [{ name: "Einkauf" }, { name: "Lager" }] });
    h.deliver();
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "unrouted", code: "ambiguous-tags" });
    expect(h.worker.status().feeders[0]?.unrouted[0]).toMatchObject({ reason: "ambiguous-tags", scopes: ["acme", "beta"] });
  });

  it("a scope without a file waits, without a deadline", async () => {
    const h = harness(jamieFeeder({ default_scope: "beta" }));
    h.listOne();
    h.answer();
    h.deliver();
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "waiting", code: "scope-unavailable", scope: "beta" });
    h.advance(2 * DAY);
    h.stores.scopes.create("beta");
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "stored", scope: "beta" });
  });

  it("a locked scope waits too", async () => {
    const h = harness();
    h.listOne();
    h.answer();
    h.deliver();
    const lock = vi.spyOn(h.stores.scopes, "open").mockImplementation(() => {
      throw new ScopeLockedError("acme", "scope-mismatch");
    });
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "waiting", code: "scope-unavailable" });
    lock.mockRestore();
  });

  it("a stored meeting whose tags now route elsewhere stays, visible as route-changed", async () => {
    const h = await stored(jamieFeeder({ ...ROUTED, routes: [{ tag: "Einkauf", scope: "acme" }, { tag: "Vertrieb", scope: "beta" }] }));
    h.answer({ ...CORRECTED, tags: [{ name: "Vertrieb" }] });
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(h.watch()?.scope).toBe("acme");
    expect(latestSourceVersion(h.stores.scopes.open("acme"), SOURCE)).toBe(2);
    expect(h.stores.scopes.exists("beta")).toBe(false);
    expect(h.worker.status().feeders[0]?.route_changed).toEqual([{ source_id: SOURCE, scope: "acme" }]);
    expect(h.logs.some((line) => line.includes('"code":"route-changed"'))).toBe(true);
    h.answer({ ...CORRECTED });
    h.advance(24 * HOUR);
    await h.worker.tick();
    expect(h.worker.status().feeders[0]?.route_changed).toEqual([]);
  });

  it("a later delivery of a stored meeting stays in its scope, even after a route change", async () => {
    const h = await stored(jamieFeeder({ default_scope: "acme" }));
    h.stores.scopes.create("beta");
    h.withConfig(jamieFeeder({ default_scope: "beta" }));
    h.deliver("delivery-2");
    await h.worker.tick();
    expect(h.job("delivery-2")).toMatchObject({ state: "stored", scope: "acme", source_id: SOURCE });
    expect(h.stores.scopes.open("beta").prepare("SELECT count(*) AS n FROM source").get()).toEqual({ n: 0 });
  });
});

describe("provider answers (§12)", () => {
  it("transport error and 5xx: back off doubling, then failed after 24 h", async () => {
    const h = harness();
    h.listOne();
    h.fake.meeting(MEETING_ID, () => json("{}", 503));
    h.deliver();
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "waiting", code: "upstream-unavailable", attempts: 1, next_try: new Date(START.getTime() + MINUTE).toISOString() });
    h.advance(MINUTE);
    await h.worker.tick();
    expect(h.job()).toMatchObject({ attempts: 2, next_try: new Date(START.getTime() + 3 * MINUTE).toISOString() });
    h.advance(DAY);
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "failed", code: "upstream-unavailable" });
  });

  it("the backoff stops at 6 h", async () => {
    const h = harness();
    h.fake.list(() => json("{}", 500));
    h.deliver();
    h.stores.ops.db.prepare("UPDATE feeder_job SET attempts = 20").run();
    await h.worker.tick();
    expect(h.job().next_try).toBe(new Date(START.getTime() + 6 * HOUR).toISOString());
  });

  it("429: next_try from X-RateLimit-Reset, no attempt counted, nothing else goes out until then", async () => {
    const h = harness();
    const resetS = START.getTime() / 1000 + 45;
    h.fake.list(() => json("{}", 429, { "x-ratelimit-reset": String(resetS) }));
    h.deliver("delivery-1");
    h.deliver("delivery-2");
    await h.worker.tick();
    expect(h.job("delivery-1")).toMatchObject({ state: "waiting", code: "rate-limited", attempts: 0, next_try: new Date(resetS * 1000).toISOString() });
    expect(h.job("delivery-2").state).toBe("queued");
    expect(h.fake.calls).toHaveLength(1);
    await h.worker.tick();
    expect(h.fake.calls).toHaveLength(1);
    h.advance(45_000);
    await h.worker.tick();
    expect(h.fake.calls.length).toBeGreaterThan(1);
  });

  it("429 with Retry-After, and with no usable time at all", async () => {
    const h = harness();
    h.fake.list(() => json("{}", 429, { "retry-after": "30" }));
    h.deliver();
    await h.worker.tick();
    expect(h.job().next_try).toBe(new Date(START.getTime() + 30_000).toISOString());
    const other = harness();
    other.fake.list(() => json("{}", 429));
    other.deliver();
    await other.worker.tick();
    expect(other.job().next_try).toBe(new Date(START.getTime() + MINUTE).toISOString());
  });

  it.each([[401], [403]])("%i: waiting, auth-failed, a log without the key", async (status) => {
    const h = harness();
    h.fake.list(() => json("{}", status));
    h.deliver();
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "waiting", code: "auth-failed" });
    expect(h.logs.some((line) => line.includes('"event":"feeder-auth-failed"'))).toBe(true);
    expect(h.logs.join("\n")).not.toContain(API_KEY);
    h.advance(3 * DAY);
    await h.worker.tick();
    expect(h.job().state).toBe("waiting");
  });

  it("a 404 for a listed meeting stays a retry, never a guess", async () => {
    const h = harness();
    h.listOne();
    h.fake.meeting(MEETING_ID, () => json("{}", 404));
    h.deliver();
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "waiting", code: "upstream-unavailable" });
  });

  it("a bug in one job leaves it visible and the next job runs", async () => {
    const h = harness();
    h.listOne();
    h.answer();
    enqueueJob(h.stores.ops.db, { feeder: "jamie-one", kind: "jamie-meeting", dedupe: "broken", locator: {} }, START);
    h.deliver();
    await h.worker.tick();
    expect(h.job("broken")).toMatchObject({ state: "waiting", code: "internal", attempts: 1 });
    expect(h.job().state).toBe("stored");
    expect(h.logs.some((line) => line.includes('"code":"internal"') && line.includes('"level":"error"'))).toBe(true);
  });
});

describe("watch (§12)", () => {
  it("checks at 2 h, 24 h and 3 d, not before; the same hash writes nothing", async () => {
    const h = await stored();
    const gets = (): number => h.fake.calls.filter((c) => c.procedure === "meetings.get").length;
    const before = gets();
    const sha = h.watch()?.last_sha;
    h.advance(2 * HOUR - 1);
    await h.worker.tick();
    expect(gets()).toBe(before);
    h.advance(1);
    await h.worker.tick();
    expect(h.watch()).toMatchObject({ step: 1, next_check: new Date(START.getTime() + 24 * HOUR).toISOString(), last_sha: sha });
    h.advance(22 * HOUR);
    await h.worker.tick();
    expect(h.watch()).toMatchObject({ step: 2, next_check: new Date(START.getTime() + 72 * HOUR).toISOString(), last_sha: sha });
    h.advance(48 * HOUR);
    await h.worker.tick();
    expect(h.watch()).toMatchObject({ step: 3, next_check: null, last_sha: sha });
    expect(gets()).toBe(before + 3);
    expect(latestSourceVersion(h.stores.scopes.open("acme"), SOURCE)).toBe(1);
    h.advance(30 * DAY);
    await h.worker.tick();
    expect(gets()).toBe(before + 3);
  });

  it("a differing answer writes a new version and a new hash", async () => {
    const h = await stored();
    const sha = h.watch()?.last_sha;
    h.answer(CORRECTED);
    h.advance(2 * HOUR);
    await h.worker.tick();
    const db = h.stores.scopes.open("acme");
    expect(latestSourceVersion(db, SOURCE)).toBe(2);
    expect(db.prepare("SELECT changes FROM source_version WHERE source_id = ?").get(SOURCE)).toEqual({ changes: '["speakers"]' });
    expect(h.watch()?.step).toBe(1);
    expect(h.watch()?.last_sha).not.toBe(sha);
    expect(h.logs.some((line) => line.includes('"event":"source-refresh"'))).toBe(true);
  });

  it("deleted: once, nothing removed; found again: restored", async () => {
    const h = await stored();
    const db = h.stores.scopes.open("acme");
    const events = (): string[] => (db.prepare("SELECT kind FROM source_event ORDER BY id").all() as { kind: string }[]).map((e) => e.kind);
    h.fake.meeting(MEETING_ID, () => json('{"error":"Meeting not found"}', 404));
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(events()).toEqual(["deleted-upstream"]);
    expect(h.watch()).toMatchObject({ step: 1, deleted_at: h.at().toISOString() });
    expect(sourceOwner(db, SOURCE)).toBeDefined();
    h.advance(22 * HOUR);
    await h.worker.tick();
    expect(events()).toEqual(["deleted-upstream"]);
    h.answer();
    h.advance(48 * HOUR);
    await h.worker.tick();
    expect(events()).toEqual(["deleted-upstream", "restored-upstream"]);
    expect(h.watch()).toMatchObject({ step: 3, deleted_at: null });
    expect(latestSourceVersion(db, SOURCE)).toBe(1);
  });

  it.each<[string, () => Response]>([
    ["500", () => json("{}", 500)],
    ["400", () => json("{}", 400)],
    ["410", () => json("{}", 410)],
    ["a body off the schema", () => json("{}")],
    ["a 200 that says nothing", () => json('{"result":{"data":{"json":null}}}')],
  ])("unreachable on %s: retried, step stays, never read as deleted", async (_name, answer) => {
    const h = await stored();
    h.fake.meeting(MEETING_ID, answer);
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(h.watch()).toMatchObject({ step: 0, deleted_at: null, next_check: new Date(h.at().getTime() + 10 * MINUTE).toISOString() });
    expect(h.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM source_event").get()).toEqual({ n: 0 });
  });

  it("a 429 on a check holds the step and takes the provider's time", async () => {
    const h = await stored();
    h.fake.meeting(MEETING_ID, () => json("{}", 429, { "retry-after": "120" }));
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(h.watch()).toMatchObject({ step: 0, next_check: new Date(h.at().getTime() + 120_000).toISOString() });
  });

  it.each([
    ["a blank transcript", { transcript: "" }, "transcript-blank"],
    ["a parse failure", { transcript: "kaputt" }, "transcript-block"],
    ["not finished any more", { summary: null }, "meeting-not-ready"],
    ["locked", { locked: true }, "meeting-locked"],
  ])("%s: no version, the code in the log, the stored version stands", async (_name, changes, code) => {
    const h = await stored();
    const sha = h.watch()?.last_sha;
    h.answer(changes);
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(latestSourceVersion(h.stores.scopes.open("acme"), SOURCE)).toBe(1);
    expect(h.watch()).toMatchObject({ step: 1, last_sha: sha });
    expect(h.logs.some((line) => line.includes(`"code":"${code}"`))).toBe(true);
  });

  it("a locked scope holds the step", async () => {
    const h = await stored();
    h.advance(2 * HOUR);
    const lock = vi.spyOn(h.stores.scopes, "open").mockImplementation(() => {
      throw new ScopeLockedError("acme", "scope-mismatch");
    });
    await h.worker.tick();
    lock.mockRestore();
    expect(h.watch()?.step).toBe(0);
  });

  it("a conflict in the store is visible and writes nothing", async () => {
    const h = await stored();
    tombstone(h);
    h.answer(CORRECTED);
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(latestSourceVersion(h.stores.scopes.open("acme"), SOURCE)).toBe(1);
    expect(h.job(`watch:${MEETING_ID}`)).toMatchObject({ state: "conflict", code: "source-conflict", scope: "acme", source_id: SOURCE });
    expect(h.watch()?.step).toBe(1);
  });
});

describe("catch-up (§12)", () => {
  it("a new feeder starts at its first tick, without a list", async () => {
    const h = harness();
    await h.worker.tick();
    expect(h.fake.calls).toEqual([]);
  });

  it("after 6 h lists since the stand minus a day; each meeting without a watch gets a job", async () => {
    const h = await stored();
    const other = { id: "7000000000000000009", startTime: "2026-11-05T15:00:00.000Z", userId: "user-9" };
    h.fake.list(() => json(listAnswer([{ id: MEETING_ID, startTime: FINGERPRINT.start_time, userId: "user-1" }, other])));
    h.fake.meeting(other.id, () => json(meetingAnswer({ id: other.id })));
    h.fake.meeting(MEETING_ID, () => json(meetingAnswer()));
    h.fake.calls.length = 0;
    h.advance(6 * HOUR - 1);
    await h.worker.tick();
    expect(h.fake.calls.filter((c) => c.procedure === "meetings.list")).toEqual([]);
    h.advance(1);
    await h.worker.tick();
    const list = h.fake.calls.find((c) => c.procedure === "meetings.list");
    expect(list?.input.startDate).toBe(new Date(START.getTime() - DAY).toISOString());
    expect(h.jobs().map((j) => j.dedupe)).toEqual(["delivery-1", `meeting:${other.id}`]);
    await h.worker.tick();
    expect(h.job(`meeting:${other.id}`)).toMatchObject({ state: "stored", source_id: `jamie:${other.id}` });
    h.fake.calls.length = 0;
    h.advance(6 * HOUR);
    await h.worker.tick();
    expect(h.fake.calls.find((c) => c.procedure === "meetings.list")?.input.startDate).toBe(new Date(START.getTime() + 6 * HOUR - DAY).toISOString());
  });

  it("stores by id what stayed ambiguous", async () => {
    const h = harness();
    const twin = { startTime: FINGERPRINT.start_time, userId: "user-1" };
    h.fake.list(() => json(listAnswer([{ id: MEETING_ID, ...twin }, { id: "7000000000000000002", ...twin }])));
    h.fake.meeting(MEETING_ID, () => json(meetingAnswer()));
    h.fake.meeting("7000000000000000002", () => json(meetingAnswer({ id: "7000000000000000002" })));
    h.deliver();
    await h.worker.tick();
    expect(h.job().state).toBe("ambiguous");
    h.advance(6 * HOUR);
    await h.worker.tick();
    await h.worker.tick();
    expect(h.job(`meeting:${MEETING_ID}`).state).toBe("stored");
    expect(h.job("meeting:7000000000000000002").state).toBe("stored");
  });

  it("a failed list keeps the stand and tries again after 10 min, not on every tick", async () => {
    const h = harness();
    await h.worker.tick();
    h.fake.list(() => json("{}", 500));
    h.advance(6 * HOUR);
    await h.worker.tick();
    expect(h.fake.calls).toHaveLength(1);
    await h.worker.tick();
    expect(h.fake.calls).toHaveLength(1);
    h.advance(10 * MINUTE);
    h.fake.list(() => json(listAnswer([])));
    await h.worker.tick();
    expect(h.fake.calls[1]?.input.startDate).toBe(new Date(START.getTime() - DAY).toISOString());
  });
});

describe("the tick", () => {
  it("returns at once while one runs, and stop waits for it", async () => {
    const h = harness();
    let release: (response: Response) => void = () => undefined;
    h.fake.list(() => new Promise<Response>((resolve) => { release = resolve; }));
    h.deliver();
    const first = h.worker.tick();
    await vi.waitFor(() => {
      expect(h.fake.calls).toHaveLength(1);
    });
    await h.worker.tick();
    expect(h.fake.calls).toHaveLength(1);
    const stopping = h.worker.stop();
    release(json(listAnswer([])));
    await Promise.all([first, stopping]);
    expect(h.job().code).toBe("meeting-not-listed");
    h.advance(HOUR);
    await h.worker.tick();
    expect(h.fake.calls).toHaveLength(1);
  });

  it("refresh and tick share one chain per source: answers never overlap", async () => {
    const h = await stored();
    let inFlight = 0;
    let peak = 0;
    const releases: (() => void)[] = [];
    h.fake.meeting(MEETING_ID, () =>
      new Promise<Response>((resolve) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        releases.push(() => {
          inFlight -= 1;
          resolve(json(meetingAnswer()));
        });
      }),
    );
    h.advance(2 * HOUR);
    const tick = h.worker.tick();
    const refresh = h.worker.refresh("acme", SOURCE);
    await vi.waitFor(() => {
      expect(releases).toHaveLength(1);
    });
    releases[0]?.();
    await vi.waitFor(() => {
      expect(releases).toHaveLength(2);
    });
    releases[1]?.();
    await Promise.all([tick, refresh]);
    expect(peak).toBe(1);
  });

  it("purges final jobs after 30 days, and only those", async () => {
    const h = await stored();
    h.fake.list(() => json(listAnswer([])));
    h.deliver("delivery-2");
    h.advance(30 * DAY + 1);
    h.stores.ops.db.prepare("UPDATE feeder_job SET state = 'waiting', next_try = ? WHERE dedupe = 'delivery-2'").run(new Date(h.at().getTime() + DAY).toISOString());
    await h.worker.tick();
    expect(h.jobs().map((j) => j.dedupe)).toEqual(["delivery-2"]);
  });
});

describe("status and secrecy", () => {
  it("reports jobs, watches and silence", async () => {
    const h = await stored();
    const status = h.worker.status().feeders[0];
    expect(status).toMatchObject({ id: "jamie-one", kind: "jamie", scopes: ["acme"], last_event_at: null, silent: false, jobs: { stored: 1 }, watches: { due: 0, finished: 0, deleted: 0 }, counters: {}, counters_since: START.toISOString(), subscriptions: [], unrouted: [], route_changed: [] });
    h.advance(48 * HOUR);
    expect(h.worker.status().feeders[0]).toMatchObject({ silent: true, watches: { due: 1 } });
  });

  it("a link only from link_template, else null", async () => {
    const plain = await stored();
    expect(plain.stores.scopes.open("acme").prepare("SELECT link FROM source").get()).toEqual({ link: null });
    const linked = await stored(jamieFeeder({ link_template: "https://jamie.example.org/m/{id}" }));
    expect(linked.stores.scopes.open("acme").prepare("SELECT link FROM source").get()).toEqual({ link: `https://jamie.example.org/m/${MEETING_ID}` });
  });

  it("ops.sqlite and the log hold no title, transcript, summary, participant or secret", async () => {
    const h = await stored();
    h.answer(CORRECTED);
    h.advance(2 * HOUR);
    await h.worker.tick();
    h.answer({ transcript: "kaputt" });
    h.advance(22 * HOUR);
    await h.worker.tick();
    const tables = h.stores.ops.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'feeder_%'").all() as { name: string }[];
    const dump = JSON.stringify(tables.map(({ name }) => h.stores.ops.db.prepare(`SELECT * FROM "${name}"`).all()));
    for (const text of [dump, h.logs.join("\n")]) {
      for (const secret of ["Abstimmung", "Lieferzeit", "Geheimwort", "Anna Beispiel", "Bert Muster", "Korrigierter", "example.org", "Einkauf", API_KEY, WEBHOOK_SECRET]) {
        expect(text).not.toContain(secret);
      }
    }
  });
});

describe("jamie: failures nobody would see (§12, §16.4)", () => {
  const FAILED = `watch-failed:${MEETING_ID}`;
  const finding = (h: Harness): Job | undefined => h.jobs().find((j) => j.dedupe === FAILED);
  const doctor = (h: Harness, id: string): unknown => checkFeeders({ configured: [{ id: "jamie-one", kind: "jamie" }], missingSecrets: [], trustedProxy: true, status: FeedersStatus.parse(h.worker.status()), now: h.at() }).find((f) => f.id === id)?.status;

  it("a watch without an answer: a finding with its code, later each time, gone with the next answer", async () => {
    const h = await stored();
    h.fake.meeting(MEETING_ID, () => json("{}", 503));
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(finding(h)).toMatchObject({ state: "failed", code: "upstream-unavailable", source_id: SOURCE, scope: "acme" });
    expect(doctor(h, "feeders-failed")).toBe("warn");
    expect(h.worker.status().feeders[0]?.job_codes).toContainEqual({ state: "failed", code: "upstream-unavailable", count: 1 });
    expect(h.watch()).toMatchObject({ step: 0, failures: 1, next_check: new Date(h.at().getTime() + 10 * MINUTE).toISOString() });
    h.advance(10 * MINUTE);
    await h.worker.tick();
    expect(h.watch()).toMatchObject({ step: 0, failures: 2, next_check: new Date(h.at().getTime() + 20 * MINUTE).toISOString() });
    h.advance(20 * MINUTE);
    await h.worker.tick();
    expect(h.watch()).toMatchObject({ failures: 3, next_check: new Date(h.at().getTime() + 40 * MINUTE).toISOString() });
    h.answer();
    h.advance(40 * MINUTE);
    await h.worker.tick();
    expect(finding(h)).toBeUndefined();
    expect(h.watch()).toMatchObject({ step: 1, failures: 0 });
    expect(doctor(h, "feeders-failed")).toBe("ok");
  });

  it("the wait stops growing at 6 h", async () => {
    const h = await stored();
    h.fake.meeting(MEETING_ID, () => json("{}", 503));
    h.advance(2 * HOUR);
    for (let i = 0; i < 9; i += 1) {
      await h.worker.tick();
      h.advance(7 * HOUR);
    }
    h.advance(-7 * HOUR);
    expect(h.watch()?.next_check).toBe(new Date(h.at().getTime() + 6 * HOUR).toISOString());
  });

  it("an answer off the schema and a refused key each have their code; the key fails feeders-auth", async () => {
    const h = await stored();
    h.fake.meeting(MEETING_ID, () => json('{"result":{"data":{"json":null}}}'));
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(finding(h)?.code).toBe("source-invalid");
    h.fake.meeting(MEETING_ID, () => json("{}", 401));
    h.advance(10 * MINUTE);
    await h.worker.tick();
    expect(finding(h)?.code).toBe("auth-failed");
    expect(doctor(h, "feeders-auth")).toBe("fail");
  });

  it("a 429 is no failure of the watch", async () => {
    const h = await stored();
    h.fake.meeting(MEETING_ID, () => json("{}", 429, { "retry-after": "120" }));
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(finding(h)).toBeUndefined();
    expect(h.watch()).toMatchObject({ failures: 0 });
  });

  it("an exception in the store: code internal, backing off, gone with the next look that works", async () => {
    const h = await stored();
    const db = h.stores.scopes.open("acme");
    db.exec("CREATE TRIGGER refuse BEFORE INSERT ON source_version BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    h.answer({ title: "Weekly neu" });
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(finding(h)).toMatchObject({ state: "failed", code: "internal" });
    expect(h.watch()).toMatchObject({ step: 0, failures: 1 });
    db.exec("DROP TRIGGER refuse");
    h.advance(10 * MINUTE);
    await h.worker.tick();
    expect(finding(h)).toBeUndefined();
    expect(h.watch()).toMatchObject({ step: 1, failures: 0 });
    expect(latestSourceVersion(db, SOURCE)).toBe(2);
  });

  it("a participant left out is counted, and the meeting is stored", async () => {
    const h = harness();
    h.listOne();
    h.answer({ participants: [{ id: "1", name: "" }, { id: "2", name: "Anna Beispiel", email: "anna@example.org" }] });
    h.deliver();
    await h.worker.tick();
    expect(h.job().state).toBe("stored");
    expect(h.worker.status().feeders[0]?.counters).toMatchObject({ participant_dropped: 1 });
    expect(h.count("SELECT count(*) AS n FROM source_participant")).toBe(1);
  });

  it("a failed job an outage ended runs again when the list names it; one that read something stays", async () => {
    const h = await stored();
    const listed = (ids: string[]): void => {
      h.fake.list(() => json(listAnswer(ids.map((id) => ({ id, startTime: "2026-11-05T09:00:00.000Z", userId: "user-1" })))));
    };
    h.stores.ops.db.prepare("INSERT INTO feeder_job (feeder, kind, dedupe, locator, state, code, created_at, updated_at) VALUES ('jamie-one', 'jamie-meeting', ?, '{}', 'failed', ?, ?, ?)").run("meeting:ausfall", "upstream-unavailable", START.toISOString(), START.toISOString());
    h.stores.ops.db.prepare("INSERT INTO feeder_job (feeder, kind, dedupe, locator, state, code, created_at, updated_at) VALUES ('jamie-one', 'jamie-meeting', ?, '{}', 'failed', ?, ?, ?)").run("meeting:kaputt", "source-invalid", START.toISOString(), START.toISOString());
    listed(["ausfall", "kaputt"]);
    h.advance(6 * HOUR);
    await h.worker.tick();
    expect(h.job("meeting:ausfall")).toMatchObject({ state: "queued", code: null, attempts: 0, locator: JSON.stringify({ meeting_id: "ausfall" }) });
    expect(h.job("meeting:kaputt")).toMatchObject({ state: "failed", code: "source-invalid" });
  });
});

describe("the purge of final jobs (§5.7)", () => {
  it("takes old jobs, and leaves every open finding until its success removes it", () => {
    const h = harness();
    const { db } = h.stores.ops;
    const findings = [CATCH_UP_AUTH, CATCH_UP_FAILED, refusedFinding("a"), routeChangedFinding("a"), watchConflictFinding("a"), watchFailedFinding("a")];
    for (const dedupe of findings) recordFinding(db, { feeder: "jamie-one", kind: "jamie-meeting", dedupe, locator: {}, state: "failed", code: "x" }, START);
    enqueueJob(db, { feeder: "jamie-one", kind: "jamie-meeting", dedupe: "alt", locator: {} }, START);
    db.prepare("UPDATE feeder_job SET state = 'failed', code = 'upstream-unavailable' WHERE dedupe = 'alt'").run();
    purgeFinalJobs(db, new Date(START.getTime() + DAY));
    expect(h.jobs().map((j) => j.dedupe).sort()).toEqual([...findings].sort());
  });
});
