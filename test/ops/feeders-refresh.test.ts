import { tombstone } from "../support/redaction.js";
import { afterEach, describe, expect, it } from "vitest";
import { feederSecrets } from "../../src/config/feeders.js";
import { parseConfig } from "../../src/config/file.js";
import { ScopeLockedError } from "../../src/db/scope-store.js";
import { latestSourceVersion } from "../../src/domain/source-read.js";
import { enqueueJob, FeederCounters } from "../../src/feeders/ops-tables.js";
import { feederWorker, type FeederWorker } from "../../src/feeders/worker.js";
import { jsonLogger } from "../../src/log.js";
import { FeedersStatus, RefreshAnswer } from "../../src/ops/schemas.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { accessApp, type AppFixture } from "../http/fixture.js";
import { postProposal, proposalBody, serviceBearer } from "../http/proposal-fixtures.js";
import { validConfig } from "../support/config.js";
import { FEEDER_ENV, fakeJamie, jamieFeeder, json, listAnswer, MEETING_ID, meetingAnswer, type FakeJamie } from "../support/feeders.js";
import { opsFixture, type OpsFixture } from "../support/ops.js";

const AT = new Date("2026-11-05T12:00:00.000Z");
const SOURCE = `jamie:${MEETING_ID}`;
const REFRESH = `/ops/sources/acme/${encodeURIComponent(SOURCE)}/refresh`;
const QUOTE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen";

interface Setup {
  f: AppFixture;
  ops: OpsFixture;
  fake: FakeJamie;
  worker: FeederWorker;
  logs: string[];
}

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

async function setup(feeders: Record<string, unknown>[] = [jamieFeeder()]): Promise<Setup> {
  const f = await accessApp(["acme"], { now: () => AT, config: { feeders }, env: FEEDER_ENV });
  fixtures.push(f);
  const fake = fakeJamie();
  const logs: string[] = [];
  const log = jsonLogger((line) => logs.push(line), () => AT);
  const config = parseConfig({ ...validConfig(), feeders });
  const worker = feederWorker({ ops: f.stores.ops.db, scopes: f.stores.scopes, config, secrets: feederSecrets(config, FEEDER_ENV), counters: new FeederCounters(() => AT, log), fetch: fake.fetch, now: () => AT, release: undefined, log });
  return { f, ops: opsFixture({ stores: f.stores, feeders: worker }), fake, worker, logs };
}

/** The recorded meeting stored by the worker. */
async function withMeeting(s: Setup): Promise<void> {
  s.fake.list(() => json(listAnswer([{ id: MEETING_ID, startTime: "2026-11-05T09:00:00.000Z", userId: "user-1" }])));
  s.fake.meeting(MEETING_ID, () => json(meetingAnswer()));
  enqueueJob(s.f.stores.ops.db, { feeder: "jamie-one", kind: "jamie-meeting", dedupe: "delivery-1", locator: { start_time: "2026-11-05T09:00:00.000Z", user_id: "user-1" } }, AT);
  await s.worker.tick();
}

const CORRECTED = "Korrigierter Name\n\n###### 00:05 - 00:40\n\nBei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.\n\nBert Muster - Firma Muster\n\n###### 00:41 - 01:10\n\nDas machen wir ab sofort so, auch bei den Geheimwort-Transcript-Teilen.";

describe("POST /ops/sources/:scope/:id/refresh", () => {
  it("needs the ops token", async () => {
    const s = await setup();
    expect((await s.ops.post(REFRESH, {}, "wrong")).status).toBe(401);
  });

  it("answers with no change: same version, upstream ok, nothing in the answer but the strict shape", async () => {
    const s = await setup();
    await withMeeting(s);
    const response = await s.ops.post(REFRESH);
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(RefreshAnswer.parse(body)).toEqual({ source: SOURCE, version_before: 1, version_after: 1, upstream: "ok", changes: [], rules: [] });
    expect(body).not.toHaveProperty("wroteVersions");
  });

  it("a correction: a new version and the rule's action, in the strict shape, and the step does not move", async () => {
    const s = await setup();
    await withMeeting(s);
    const { token } = serviceBearer(s.f);
    const proposal = await postProposal(s.f, token, proposalBody({ source: { kind: "jamie", id: SOURCE, quote: QUOTE, timestamp_s: 5, link: null }, speaker: "Anna Beispiel", said_at: "2026-11-05T09:00:05Z", valid_from: "2026-11-05" }));
    expect(proposal.status).toBe(201);
    s.fake.meeting(MEETING_ID, () => json(meetingAnswer({ transcript: CORRECTED })));
    const response = await s.ops.post(REFRESH);
    expect(response.status).toBe(200);
    const answer = RefreshAnswer.parse(await response.json());
    expect(answer).toMatchObject({ source: SOURCE, version_before: 1, version_after: 2, upstream: "ok", changes: ["speakers"] });
    expect(answer.rules).toHaveLength(1);
    expect(answer.rules[0]?.action).toBe("speaker-updated");
    expect(answer.rules[0]?.ref).toMatch(/^rule\//);
    const watch = s.f.stores.ops.db.prepare("SELECT step, next_check FROM feeder_watch").get();
    expect(watch).toEqual({ step: 0, next_check: new Date(AT.getTime() + 2 * 3_600_000).toISOString() });
    expect(s.logs.filter((line) => line.includes('"event":"source-refresh"'))).toHaveLength(1);
    expect(s.f.stores.ops.getBackupState("acme")?.versionCount).toBeGreaterThan(0);
  });

  it("upstream unreachable: 200 with the state, nothing changed", async () => {
    const s = await setup();
    await withMeeting(s);
    s.fake.meeting(MEETING_ID, () => json("{}", 503));
    const answer = RefreshAnswer.parse(await (await s.ops.post(REFRESH)).json());
    expect(answer).toEqual({ source: SOURCE, version_before: 1, version_after: 1, upstream: "unreachable", changes: [], rules: [] });
  });

  it("upstream deleted: once, then restored", async () => {
    const s = await setup();
    await withMeeting(s);
    const events = (): unknown[] => s.f.stores.scopes.open("acme").prepare("SELECT kind FROM source_event ORDER BY id").all();
    s.fake.meeting(MEETING_ID, () => json("{}", 404));
    expect(RefreshAnswer.parse(await (await s.ops.post(REFRESH)).json()).upstream).toBe("deleted");
    await s.ops.post(REFRESH);
    expect(events()).toEqual([{ kind: "deleted-upstream" }]);
    s.fake.meeting(MEETING_ID, () => json(meetingAnswer()));
    expect(RefreshAnswer.parse(await (await s.ops.post(REFRESH)).json()).upstream).toBe("ok");
    expect(events()).toEqual([{ kind: "deleted-upstream" }, { kind: "restored-upstream" }]);
  });

  it("a jamie source without a watch row takes its id from jamie:<id>, and gets a row at the last step", async () => {
    const s = await setup();
    await withMeeting(s);
    s.f.stores.ops.db.prepare("DELETE FROM feeder_watch").run();
    s.fake.meeting(MEETING_ID, () => json(meetingAnswer({ transcript: CORRECTED })));
    const answer = RefreshAnswer.parse(await (await s.ops.post(REFRESH)).json());
    expect(answer.version_after).toBe(2);
    expect(s.fake.calls.at(-1)?.input).toEqual({ meetingId: MEETING_ID });
    expect(s.f.stores.ops.db.prepare("SELECT external_id, step, next_check FROM feeder_watch").get()).toEqual({ external_id: MEETING_ID, step: 3, next_check: null });
    expect(RefreshAnswer.parse(await (await s.ops.post(REFRESH)).json()).version_after).toBe(2);
    expect(latestSourceVersion(s.f.stores.scopes.open("acme"), SOURCE)).toBe(2);
  });

  it("a scope without a file is 400, a bad scope name too", async () => {
    const s = await setup();
    const unknown = await s.ops.post(`/ops/sources/beta/${encodeURIComponent(SOURCE)}/refresh`);
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toEqual({ error: "scope-unknown" });
    expect((await s.ops.post(`/ops/sources/NO_SCOPE/${encodeURIComponent(SOURCE)}/refresh`)).status).toBe(400);
  });

  it("an unknown source is 404", async () => {
    const s = await setup();
    const response = await s.ops.post("/ops/sources/acme/jamie%3Aunknown/refresh");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not-found" });
  });

  it("a foreign source (a grant's) is 409 not-refreshable, and no provider call", async () => {
    const s = await setup();
    const { token } = serviceBearer(s.f);
    const posted = await s.f.app.request("/v1/sources", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(mailRequest()) });
    expect(posted.status).toBe(201);
    const { id } = (await posted.json()) as { id: string };
    const response = await s.ops.post(`/ops/sources/acme/${encodeURIComponent(id)}/refresh`);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "not-refreshable" });
    expect(s.fake.calls).toEqual([]);
  });

  it("a feeder no longer configured is 409 not-refreshable", async () => {
    const s = await setup();
    await withMeeting(s);
    const ops = opsFixture({ stores: s.f.stores, feeders: feederWorker({ ops: s.f.stores.ops.db, scopes: s.f.stores.scopes, config: parseConfig(validConfig()), secrets: new Map(), counters: new FeederCounters(() => AT, jsonLogger(() => undefined)), fetch: s.fake.fetch, now: () => AT, release: undefined, log: jsonLogger(() => undefined) }) });
    expect((await ops.post(REFRESH)).status).toBe(409);
  });

  it("a redacted source is 409 not-refreshable", async () => {
    const s = await setup();
    await withMeeting(s);
    tombstone(s.f.stores.scopes.open("acme"), `source/${SOURCE}`);
    expect((await s.ops.post(REFRESH)).status).toBe(409);
  });

  it("a locked scope is 503 scope-locked, not an internal error", async () => {
    const s = await setup();
    const locked: FeederWorker = { ...s.worker, refresh: () => Promise.reject(new ScopeLockedError("acme", "scope-mismatch")) };
    const ops = opsFixture({ stores: s.f.stores, feeders: locked });
    const response = await ops.post(REFRESH);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "scope-locked" });
  });
});

describe("GET /ops/feeders", () => {
  it("answers FeedersStatus", async () => {
    const s = await setup();
    await withMeeting(s);
    const response = await s.ops.get("/ops/feeders");
    expect(response.status).toBe(200);
    const status = FeedersStatus.parse(await response.json());
    expect(status.feeders[0]).toMatchObject({ id: "jamie-one", kind: "jamie", scopes: ["acme"], jobs: { stored: 1 }, watches: { due: 0, finished: 0, deleted: 0 } });
  });

  it("is empty without a feeder", async () => {
    const s = await setup([]);
    expect(await (await s.ops.get("/ops/feeders")).json()).toEqual({ feeders: [], runners: [] });
  });
});
