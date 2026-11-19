import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { feederSecrets } from "../../src/config/feeders.js";
import { parseConfig } from "../../src/config/file.js";
import { FeederCounters, notCreatedId, saveSubscription, type SubscriptionFolder } from "../../src/feeders/ops-tables.js";
import { feederWorker } from "../../src/feeders/worker.js";
import { jsonLogger } from "../../src/log.js";
import { validConfig } from "../support/config.js";
import { FEEDER_ENV, jamieFeeder, json, recording } from "../support/feeders.js";
import { CLIENT_SECRET, CLIENT_STATE, fakeGraph, GRAPH_ENV, graphFeeder, mailAnswer, MAILBOX, mailPath, MESSAGE_ID, subscriptionAnswer, TENANT } from "../support/graph.js";
import { accessApp, type AppFixture } from "./fixture.js";

const AT = new Date("2026-11-05T12:00:00.000Z");
const PATH = "/v1/events/graph/graph-one";
const LIFECYCLE = `${PATH}/lifecycle`;
const BODY = recording("graph-notification.json");

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

async function app(config: Record<string, unknown> = {}, env: Record<string, string> = {}): Promise<AppFixture> {
  const f = await accessApp(["acme"], { now: () => AT, config: { feeders: [jamieFeeder(), graphFeeder()], ...config }, env: { ...FEEDER_ENV, ...GRAPH_ENV, ...env } });
  fixtures.push(f);
  subscribe(f, "subscription-inbox", "inbox");
  return f;
}

function subscribe(f: AppFixture, id: string, folder: SubscriptionFolder, feeder = "graph-one"): void {
  saveSubscription(f.stores.ops.db, { feeder, mailbox: MAILBOX, folder, subscription_id: id, expires_at: "2026-11-12T12:00:00.000Z", renew_at: "2026-11-09T00:00:00.000Z", state: "active", code: null });
}

const post = (f: AppFixture, body: string, path = PATH): Promise<Response> => Promise.resolve(f.app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body }));

interface Item {
  subscriptionId?: unknown;
  clientState?: unknown;
  tenantId?: unknown;
  resource?: unknown;
  resourceData?: unknown;
  lifecycleEvent?: unknown;
}

function batch(changes: Item = {}): string {
  const [item] = (JSON.parse(BODY) as { value: Item[] }).value;
  return JSON.stringify({ value: [{ ...item, ...changes }] });
}

interface Job {
  kind: string;
  dedupe: string;
  state: string;
  locator: string;
}
const jobs = (f: AppFixture): Job[] => f.stores.ops.db.prepare("SELECT kind, dedupe, state, locator FROM feeder_job ORDER BY seq").all() as Job[];
const counted = (f: AppFixture, counter: string): boolean => f.logs.some((line) => line.includes('"event-rejected"') && line.includes(`"${counter}"`));
const lastEvent = (f: AppFixture): unknown => f.stores.ops.db.prepare("SELECT at FROM feeder_cursor WHERE feeder = 'graph-one' AND stream = 'events'").get();

function opsDump(f: AppFixture): string {
  const tables = f.stores.ops.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'feeder_%'").all() as { name: string }[];
  return JSON.stringify(tables.map(({ name }) => f.stores.ops.db.prepare(`SELECT * FROM "${name}"`).all()));
}

async function expectIgnored(f: AppFixture, response: Response, counter: string): Promise<void> {
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ accepted: true });
  expect(jobs(f)).toEqual([]);
  expect(lastEvent(f)).toBeUndefined();
  expect(counted(f, counter), counter).toBe(true);
}

describe("validation (§8.2 step 2)", () => {
  it.each([PATH, LIFECYCLE])("%s echoes the token as plain text", async (path) => {
    const f = await app();
    const token = "Validation: Token mit <Zeichen> & Umlaut äöü";
    const response = await f.app.request(`${path}?validationToken=${encodeURIComponent(token)}`, { method: "POST" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await response.text()).toBe(token);
    expect(jobs(f)).toEqual([]);
  });

  it("the limit is 1024 bytes, counted as bytes", async () => {
    const f = await app();
    const ok = await f.app.request(`${PATH}?validationToken=${"a".repeat(1024)}`, { method: "POST" });
    expect(ok.status).toBe(200);
    const long = await f.app.request(`${PATH}?validationToken=${"a".repeat(1025)}`, { method: "POST" });
    expect(long.status).toBe(400);
    expect(await long.json()).toEqual({ error: "validation-failed" });
    const umlauts = await f.app.request(`${PATH}?validationToken=${encodeURIComponent("ä".repeat(513))}`, { method: "POST" });
    expect(umlauts.status).toBe(400);
  });
});

describe("feeder and limits", () => {
  it("unknown and wrong kind: the same 404, also with a validation token", async () => {
    const f = await app();
    for (const path of ["/v1/events/graph/unknown", "/v1/events/graph/jamie-one", "/v1/events/graph/unknown/lifecycle", "/v1/events/graph/jamie-one?validationToken=x"]) {
      const response = await f.app.request(path, { method: "POST", body: BODY });
      expect(response.status, path).toBe(404);
      expect(await response.json()).toEqual({ error: "not-found" });
    }
  });

  it("needs no grant, and sends no challenge", async () => {
    const f = await app();
    const response = await post(f, BODY);
    expect(response.status).toBe(202);
    expect(response.headers.get("www-authenticate")).toBeNull();
  });

  it("over 256 KiB is 413, declared or real", async () => {
    const f = await app();
    const big = "x".repeat(256 * 1024 + 1);
    expect((await post(f, big)).status).toBe(413);
    const stream = new ReadableStream<Uint8Array>({ start: (c) => { c.enqueue(new TextEncoder().encode(big)); c.close(); } });
    const streamed = await f.app.request(PATH, { method: "POST", body: stream, duplex: "half" });
    expect(streamed.status).toBe(413);
    expect(jobs(f)).toEqual([]);
  });

  it("over events_per_minute is 429 with Retry-After for a valid batch, before anything is read", async () => {
    const f = await app({ limits: { events_per_minute: 2 } });
    expect((await post(f, BODY)).status).toBe(202);
    expect((await post(f, BODY)).status).toBe(202);
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled += 1;
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const request = new Request(`https://groundnote.example.org${PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body, duplex: "half" });
    const limited = await f.app.request(request);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(pulled).toBe(0);
    expect(request.bodyUsed).toBe(false);
  });

  it("a validation spends nothing of the feeder's budget, so a valid batch still goes through", async () => {
    const f = await app({ limits: { events_per_minute: 1 } });
    for (let i = 0; i < 5; i += 1) expect((await f.app.request(`${PATH}?validationToken=abc`, { method: "POST" })).status).toBe(200);
    expect((await post(f, BODY)).status).toBe(202);
    expect(jobs(f)).toHaveLength(1);
  });

  it("batches without a valid clientState spend nothing, so a valid batch from the same address still goes through", async () => {
    const f = await app({ limits: { events_per_minute: 1, event_rejections_per_minute: 1 } });
    for (let i = 0; i < 5; i += 1) expect((await post(f, batch({ clientState: "falsch" }))).status).toBe(202);
    expect(counted(f, "client_state_batch_rejected")).toBe(true);
    expect((await post(f, BODY)).status).toBe(202);
    expect(jobs(f)).toHaveLength(1);
  });

  it("a batch with a valid clientState and no job is a proven delivery: the feeder's budget, not the address's refusals", async () => {
    const f = await app({ limits: { events_per_minute: 1, event_rejections_per_minute: 1 } });
    expect((await post(f, batch({ subscriptionId: "gibt-es-nicht" }))).status).toBe(202);
    expect(counted(f, "unknown_subscription")).toBe(true);
    expect(counted(f, "client_state_batch_rejected")).toBe(false);
    expect((await post(f, "{}")).status).toBe(429);
    const other = await app({ limits: { event_rejections_per_minute: 1 } });
    for (let i = 0; i < 3; i += 1) expect((await post(other, batch({ subscriptionId: "gibt-es-nicht" }))).status).toBe(202);
    expect((await post(other, BODY)).status).toBe(202);
    expect(jobs(other)).toHaveLength(1);
  });

  it("503 when queueing fails, so Graph sends it again, and it is logged without content", async () => {
    const f = await app();
    f.stores.ops.db.exec("CREATE TRIGGER refuse BEFORE INSERT ON feeder_job BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    const response = await post(f, BODY);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "internal" });
    expect(lastEvent(f)).toBeUndefined();
    f.stores.ops.db.exec("DROP TRIGGER refuse");
    expect((await post(f, BODY)).status).toBe(202);
    expect(jobs(f)).toHaveLength(1);
  });
});

describe("a notification (§8.2 steps 3 to 6)", () => {
  it("queues a mail job with mailbox from the stored row and id from resourceData", async () => {
    const f = await app();
    const response = await post(f, BODY);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: true });
    expect(jobs(f)).toEqual([{ kind: "graph-mail", dedupe: `${MAILBOX}/${MESSAGE_ID}`, state: "queued", locator: JSON.stringify({ mailbox: MAILBOX, message_id: MESSAGE_ID, folder: "inbox" }) }]);
    expect(lastEvent(f)).toEqual({ at: AT.toISOString() });
  });

  it("a repeat of the same notification is a no-op", async () => {
    const f = await app();
    await post(f, BODY);
    await post(f, BODY);
    expect(jobs(f)).toHaveLength(1);
  });

  it.each<[string, string]>([
    ["not JSON", "{"],
    ["no value", "{}"],
    ["an empty value", '{"value":[]}'],
    ["a value of a wrong type", '{"value":[{"subscriptionId":1}]}'],
    ["over 1000 items", JSON.stringify({ value: Array.from({ length: 1001 }, () => ({})) })],
  ])("%s: 202, counter payload_invalid, no job", async (_, body) => {
    const f = await app();
    await expectIgnored(f, await post(f, body), "payload_invalid");
  });

  it.each<[string, Item, string]>([
    ["a wrong clientState", { clientState: "x".repeat(35) }, "client_state_rejected"],
    ["a missing clientState", { clientState: undefined }, "client_state_rejected"],
    ["a null clientState", { clientState: null }, "client_state_rejected"],
    ["an empty clientState", { clientState: "" }, "client_state_rejected"],
    ["a wrong tenant", { tenantId: "00000000-0000-4000-8000-00000000ffff" }, "tenant_rejected"],
    ["a missing tenant", { tenantId: undefined }, "tenant_rejected"],
    ["an unknown subscription", { subscriptionId: "not-ours" }, "unknown_subscription"],
    ["a missing subscription", { subscriptionId: undefined }, "unknown_subscription"],
    ["a missing id", { resourceData: {} }, "id_rejected"],
    ["no resourceData", { resourceData: undefined }, "id_rejected"],
  ])("%s: 202, its counter, no effect", async (_, changes, counter) => {
    const f = await app();
    await expectIgnored(f, await post(f, batch(changes)), counter);
  });

  it("a subscription of another feeder is unknown here", async () => {
    const f = await app(
      { feeders: [graphFeeder(), graphFeeder({ id: "graph-two", mailboxes: [{ address: "zwei@example.org", scope: "acme", folders: ["inbox"] }] })] },
      { GROUNDNOTE_FEEDER_GRAPH_TWO_CLIENT_SECRET: "client-secret-two-never-in-a-log", GROUNDNOTE_FEEDER_GRAPH_TWO_CLIENT_STATE: "client-state-two-0123456789012345678" },
    );
    f.stores.ops.db.prepare("DELETE FROM feeder_subscription").run();
    saveSubscription(f.stores.ops.db, { feeder: "graph-two", mailbox: "zwei@example.org", folder: "inbox", subscription_id: "subscription-inbox", expires_at: "2026-11-12T12:00:00.000Z", renew_at: "2026-11-09T00:00:00.000Z", state: "active", code: null });
    await expectIgnored(f, await post(f, BODY), "unknown_subscription");
  });

  it("the mark of a subscription Graph never created is no subscription", async () => {
    const f = await app();
    await expectIgnored(f, await post(f, batch({ subscriptionId: notCreatedId("graph-one", MAILBOX, "inbox") })), "unknown_subscription");
  });

  it("the good items of a batch count, each bad one has its counter", async () => {
    const f = await app();
    const [item] = (JSON.parse(BODY) as { value: Item[] }).value;
    const body = JSON.stringify({ value: [item, { ...item, clientState: "falsch" }, { ...item, tenantId: TENANT.replace("1", "2") }, { ...item, resourceData: { id: "../fremd" } }] });
    expect((await post(f, body)).status).toBe(202);
    expect(jobs(f).map((job) => job.dedupe)).toEqual([`${MAILBOX}/${MESSAGE_ID}`]);
    for (const counter of ["client_state_rejected", "tenant_rejected", "id_rejected"]) expect(counted(f, counter), counter).toBe(true);
  });

  it("no secret and no resource reaches a log, a job or an answer", async () => {
    const f = await app();
    const response = await post(f, batch({ clientState: "falsch" }));
    await post(f, BODY);
    const everything = [opsDump(f), ...f.logs, await response.text()].join("\n");
    for (const secret of [CLIENT_STATE, CLIENT_SECRET, "falsch", "fremd@example.com"]) expect(everything).not.toContain(secret);
    for (const line of f.logs) expect(line).not.toContain(MAILBOX);
  });
});

describe("chats and lifecycle", () => {
  it("a chat item queues graph-chats with no id at all", async () => {
    const f = await app();
    subscribe(f, "subscription-chats", "chats");
    expect((await post(f, batch({ subscriptionId: "subscription-chats", resourceData: { id: "../../fremd" } }))).status).toBe(202);
    expect(jobs(f)).toEqual([{ kind: "graph-chats", dedupe: `chats:${MAILBOX}`, state: "queued", locator: JSON.stringify({ mailbox: MAILBOX }) }]);
  });

  it("the next chat item revives a finished job, and covers an open one", async () => {
    const f = await app();
    subscribe(f, "subscription-chats", "chats");
    const item = batch({ subscriptionId: "subscription-chats" });
    await post(f, item);
    await post(f, item);
    expect(jobs(f)).toHaveLength(1);
    f.stores.ops.db.prepare("UPDATE feeder_job SET state = 'stored'").run();
    await post(f, item);
    expect(jobs(f)[0]?.state).toBe("queued");
  });

  it("a lifecycle event queues its job, from the stored subscription", async () => {
    const f = await app();
    const response = await post(f, recording("graph-lifecycle.json"), LIFECYCLE);
    expect(response.status).toBe(202);
    expect(jobs(f)).toEqual([{ kind: "graph-lifecycle", dedupe: "lifecycle:subscription-inbox/missed", state: "queued", locator: JSON.stringify({ subscription: "subscription-inbox", event: "missed" }) }]);
  });

  it.each<[string, Item, string]>([
    ["a wrong clientState", { clientState: "falsch" }, "client_state_rejected"],
    ["a wrong tenant", { tenantId: "x" }, "tenant_rejected"],
    ["an unknown subscription", { subscriptionId: "not-ours" }, "unknown_subscription"],
    ["an unknown event", { lifecycleEvent: "somethingNew" }, "event_ignored"],
    ["no event", { lifecycleEvent: undefined }, "event_ignored"],
  ])("lifecycle with %s: 202, its counter, no job", async (_, changes, counter) => {
    const f = await app();
    const [item] = (JSON.parse(recording("graph-lifecycle.json")) as { value: Item[] }).value;
    await expectIgnored(f, await post(f, JSON.stringify({ value: [{ ...item, ...changes }] }), LIFECYCLE), counter);
  });
});

describe("SSRF: nothing of a notification chooses where a request goes", () => {
  const HOSTILE_IDS = ["../../users/fremd@example.com/messages/x", "..%2f..%2fadmin", "%2e%2e/x", "https://example.com/x", "http://169.254.169.254/latest", "@example.com", "x@example.com", "a?b=c", "a#b", "a b", "a\\b", "a\nb", ".", "..", "x".repeat(1025), ""];

  it.each(HOSTILE_IDS)("the id %j is rejected before any job exists", async (id) => {
    const f = await app();
    await expectIgnored(f, await post(f, batch({ resourceData: { id } })), "id_rejected");
  });

  function worker(f: AppFixture, fake: ReturnType<typeof fakeGraph>): ReturnType<typeof feederWorker> {
    const config = parseConfig({ ...validConfig(), feeders: [graphFeeder()] });
    const log = jsonLogger(() => undefined, () => AT);
    return feederWorker({ ops: f.stores.ops.db, scopes: f.stores.scopes, config, secrets: feederSecrets(config, GRAPH_ENV), counters: new FeederCounters(() => AT, log), fetch: fake.fetch, now: () => AT, release: undefined, log });
  }

  it("a hostile resource is never read: the worker asks only the stored mailbox, on the allow list", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.constantFrom("https://example.com/x", "../../users/fremd@example.com", "users/fremd@example.com/messages/a", "subscriptions/x", "@example.com"), fc.string()),
        fc.stringMatching(/^[A-Za-z0-9_=+/-]{1,40}$/),
        async (resource, id) => {
          const f = await app();
          const fake = fakeGraph();
          fake.on("POST", "/subscriptions", () => json(subscriptionAnswer("subscription-inbox", new Date(AT.getTime() + 600_000_000))));
          fake.on("GET", mailPath(id), () => json(mailAnswer({ hasAttachments: false })));
          fake.on("GET", `${mailPath(id)}/attachments`, () => json('{"value":[]}'));
          expect((await post(f, batch({ resource, resourceData: { id } }))).status).toBe(202);
          await worker(f, fake).tick();
          expect(fake.refused).toEqual([]);
          for (const call of fake.calls) {
            const url = new URL(call.url);
            expect(["https://graph.microsoft.com", "https://login.microsoftonline.com"]).toContain(url.origin);
          }
          expect(fake.to("GET", mailPath(id))).toHaveLength(1);
          const stored = f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM source").get() as { n: number };
          expect(stored.n).toBe(1);
          f.close();
          fixtures.pop();
        },
      ),
      { numRuns: 15 },
    );
  });
});
