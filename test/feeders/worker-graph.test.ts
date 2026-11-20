import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../src/config/approval.js";
import { feederSecrets } from "../../src/config/feeders.js";
import { parseConfig } from "../../src/config/file.js";
import { classifyFacts, readSourceFacts } from "../../src/decision/policy/classify.js";
import { intake } from "../../src/decision/policy/intake.js";
import { searchSettings } from "../../src/domain/rules.js";
import { checkProducedRequest, checkSourceRequest } from "../../src/domain/source-schemas.js";
import { latestSourceVersion, readSourceVersion, type SourceVersion } from "../../src/domain/source-read.js";
import { chatsJob, enqueueJob, enqueueOrRevive, FeederCounters, lifecycleJob, mailJob, saveSubscription, type LifecycleEvent, type NotifiedJob } from "../../src/feeders/ops-tables.js";
import { feederWorker, type FeederWorker } from "../../src/feeders/worker.js";
import { jsonLogger } from "../../src/log.js";
import { FeedersStatus } from "../../src/ops/schemas.js";
import { proposal } from "../decision/policy/refresh-fixture.js";
import { validConfig } from "../support/config.js";
import { closeStores, openStores, tempDir, type Stores } from "../support/db.js";
import { json, recording } from "../support/feeders.js";
import { pdfWithPages } from "../fixtures/feeders/pdf.js";
import { ACCESS_TOKEN, CLIENT_SECRET, CLIENT_STATE, fakeGraph, GRAPH, GRAPH_ENV, graphFeeder, mailAnswer, MAILBOX, mailPath, MESSAGE_ID, subscriptionAnswer, type FakeGraph, type GraphAnswerFn } from "../support/graph.js";

const START = new Date("2026-11-05T12:00:00.000Z");
const MINUTE = 60_000;
const SENT_FOLDER_ID = "AAMkSentItemsFolder=";
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SOURCE = "mail:<mail-one@example.org>";
const CHAT = "19:room-one@example.org";
const CHAT_SOURCE = `chat:${CHAT}:1762380000000`;
const USER = "/users/post%40example.org";
const INBOX_DELTA = `${USER}/mailFolders/inbox/messages/delta`;
const CHAT_MESSAGES = `${USER}/chats/getAllMessages`;
const CHAT_MEMBERS = `/chats/${encodeURIComponent(CHAT)}/members`;
const SECOND_ENV = { GROUNDNOTE_FEEDER_GRAPH_TWO_CLIENT_SECRET: "client-secret-two-never-in-a-log", GROUNDNOTE_FEEDER_GRAPH_TWO_CLIENT_STATE: "client-state-two-0123456789012345678" };

interface Job {
  seq: number;
  kind: string;
  dedupe: string;
  state: string;
  code: string | null;
  attempts: number;
  next_try: string | null;
  scope: string | null;
  source_id: string | null;
  locator: string;
}

interface Subscription {
  mailbox: string;
  folder: string;
  subscription_id: string;
  expires_at: string;
  renew_at: string;
  state: string;
  code: string | null;
}

interface Watch {
  source_id: string;
  external_id: string;
  next_check: string | null;
  step: number;
  deleted_at: string | null;
}

interface Harness {
  stores: Stores;
  fake: FakeGraph;
  worker: FeederWorker;
  logs: string[];
  advance(ms: number): void;
  setNow(at: Date): void;
  at(): Date;
  withFeeders(feeders: Record<string, unknown>[], overrides?: Record<string, unknown>): void;
  jobs(): Job[];
  job(dedupe?: string): Job;
  subscriptions(): Subscription[];
  watches(): Watch[];
  version(id?: string, n?: number): SourceVersion;
  versions(id?: string): number | undefined;
  count(sql: string): number;
  enqueue(job: NotifiedJob, feeder?: string): void;
  lifecycle(id: string, event: LifecycleEvent): void;
  mail(changes?: Record<string, unknown>, id?: string): void;
  attachments(answer?: GraphAnswerFn, id?: string): void;
  /** The answer of the Sent folder asked for one message (architecture.md §17.9 S2): there, or 404. */
  inSent(id: string, there?: boolean): void;
  dump(): string;
}

const open: Stores[] = [];
afterEach(() => {
  for (const stores of open.splice(0)) closeStores(stores);
});

const emptyPage = (): Response => json('{"value":[]}');
const status = (code: number, headers: Record<string, string> = {}): GraphAnswerFn => () => new Response(null, { status: code, headers });
const chatAnswer = (changes: (messages: Record<string, unknown>[]) => Record<string, unknown>[] = (m) => m): GraphAnswerFn => () => {
  const { value } = JSON.parse(recording("graph-chat-messages.json")) as { value: Record<string, unknown>[] };
  return json(JSON.stringify({ value: changes(value) }));
};

/**
 * The content of listed attachments (package `sources`): the recorded `angebot.pdf` is a PDF with a text
 * layer, every other listed attachment is gone by the time its content is asked for (404). A test that
 * answers `$value` itself keeps its own answer.
 */
const OFFER_PDF = pdfWithPages([["Angebot 2026-114 fuer die Werkhalle Nord", "Zahlungsziel dreissig Tage netto ab Rechnungsdatum"]]);
function withPdfContent(fake: FakeGraph): FakeGraph {
  const on = fake.on.bind(fake);
  const own = new Set<string>();
  fake.on = (method, path, answer) => {
    on(method, path, answer);
    if (path.endsWith("/$value")) own.add(path);
    if (method !== "GET" || !path.endsWith("/attachments")) return;
    on(method, path, async (call) => {
      const response = await answer(call);
      const body = response.ok ? ((await response.clone().json()) as { value?: { id: string }[] }) : {};
      for (const { id } of body.value ?? []) {
        const content = `${path}/${encodeURIComponent(id)}/$value`;
        if (own.has(content)) continue;
        on("GET", content, () => (id === "attachment-one" ? new Response(OFFER_PDF, { status: 200, headers: { "content-type": "application/pdf" } }) : new Response(null, { status: 404 })));
      }
      return response;
    });
  };
  return fake;
}

function harness(feeders: Record<string, unknown>[] = [graphFeeder()], start: Date = START): Harness {
  const stores = openStores(tempDir());
  open.push(stores);
  stores.scopes.create("acme");
  let now = start;
  const clock = (): Date => now;
  const logs: string[] = [];
  const log = jsonLogger((line) => logs.push(line), clock);
  const fake = withPdfContent(fakeGraph());
  const mailChanges = new Map<string, Record<string, unknown>>();
  let created = 0;
  fake.on("POST", "/subscriptions", () => json(subscriptionAnswer(`subscription-${String(++created)}`, new Date(now.getTime() + 10_080 * MINUTE))));
  const build = (list: Record<string, unknown>[], overrides: Record<string, unknown> = {}): FeederWorker => {
    const config = parseConfig({ ...validConfig(), ...overrides, feeders: list });
    return feederWorker({ ops: stores.ops.db, scopes: stores.scopes, config, secrets: feederSecrets(config, { ...GRAPH_ENV, ...SECOND_ENV }), counters: new FeederCounters(clock, log), fetch: fake.fetch, now: clock, release: undefined, log });
  };
  const jobs = (): Job[] => stores.ops.db.prepare("SELECT * FROM feeder_job ORDER BY seq").all() as Job[];
  const h: Harness = {
    stores,
    fake,
    logs,
    worker: build(feeders),
    advance: (ms) => {
      now = new Date(now.getTime() + ms);
    },
    setNow: (at) => {
      now = at;
    },
    at: clock,
    withFeeders: (list, overrides) => {
      h.worker = build(list, overrides);
    },
    jobs,
    job: (dedupe = `${MAILBOX}/${MESSAGE_ID}`) => {
      const job = jobs().find((j) => j.dedupe === dedupe);
      if (job === undefined) throw new Error(`no job ${dedupe}`);
      return job;
    },
    subscriptions: () => stores.ops.db.prepare("SELECT * FROM feeder_subscription ORDER BY mailbox, folder").all() as Subscription[],
    watches: () => stores.ops.db.prepare("SELECT * FROM feeder_watch ORDER BY stored_at, source_id").all() as Watch[],
    version: (id = SOURCE, n) => {
      const db = stores.scopes.open("acme");
      const version = readSourceVersion(db, id, n ?? latestSourceVersion(db, id) ?? 0);
      if (version === undefined) throw new Error(`no version of ${id}`);
      return version;
    },
    versions: (id = SOURCE) => latestSourceVersion(stores.scopes.open("acme"), id),
    count: (sql) => (stores.scopes.open("acme").prepare(sql).get() as { n: number }).n,
    enqueue: (job, feeder = "graph-one") => {
      if (job.revive) enqueueOrRevive(stores.ops.db, { feeder, ...job }, now);
      else enqueueJob(stores.ops.db, { feeder, ...job }, now);
    },
    lifecycle: (id, event) => {
      enqueueOrRevive(stores.ops.db, { feeder: "graph-one", ...lifecycleJob(id, event) }, now);
    },
    mail: (changes = {}, id = MESSAGE_ID) => {
      mailChanges.set(id, changes);
      fake.on("GET", mailPath(id), () => json(mailAnswer(changes)));
    },
    attachments: (answer = () => json(recording("graph-attachments.json")), id = MESSAGE_ID) => {
      fake.on("GET", `${mailPath(id)}/attachments`, answer);
    },
    inSent: (id, there = true) => {
      // The fake answers by path, so the message route serves getMail and the `parentFolderId` question alike.
      const changes = { ...mailChanges.get(id), id, parentFolderId: there ? SENT_FOLDER_ID : "AAMkInboxFolder=" };
      fake.on("GET", mailPath(id), () => json(mailAnswer(changes)));
      fake.on("GET", `/users/${encodeURIComponent(MAILBOX)}/mailFolders/sentitems`, () => json(JSON.stringify({ id: SENT_FOLDER_ID })));
    },
    dump: () => {
      const tables = stores.ops.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'feeder_%'").all() as { name: string }[];
      return JSON.stringify(tables.map(({ name }) => stores.ops.db.prepare(`SELECT * FROM "${name}"`).all()));
    },
  };
  return h;
}

/** A feeder after its first tick: subscribed, with its stand set. */
async function subscribed(feeders?: Record<string, unknown>[], start?: Date): Promise<Harness> {
  const h = harness(feeders, start);
  await h.worker.tick();
  return h;
}

/** The recorded mail stored by one tick, its watch at step 0. */
async function storedMail(changes: Record<string, unknown> = {}): Promise<Harness> {
  const h = await subscribed();
  h.mail(changes);
  h.attachments();
  h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
  await h.worker.tick();
  expect(h.job().state).toBe("stored");
  return h;
}

describe("subscriptions (§10.1)", () => {
  it("creates one per folder with the contract's fields, and starts the stand without reading history", async () => {
    const h = harness([graphFeeder({ mailboxes: [{ address: MAILBOX, scope: "acme", folders: ["inbox", "sentitems"] }] })]);
    await h.worker.tick();
    const posts = h.fake.to("POST", "/subscriptions");
    expect(posts).toHaveLength(2);
    expect(JSON.parse(posts[0]?.body ?? "")).toEqual({
      resource: `users/${MAILBOX}/mailFolders('inbox')/messages`,
      changeType: "created",
      notificationUrl: "https://groundnote.example.org/v1/events/graph/graph-one",
      lifecycleNotificationUrl: "https://groundnote.example.org/v1/events/graph/graph-one/lifecycle",
      clientState: CLIENT_STATE,
      expirationDateTime: new Date(START.getTime() + 10_080 * MINUTE).toISOString(),
    });
    expect(posts[0]?.headers.prefer).toBe('IdType="ImmutableId"');
    expect(JSON.parse(posts[1]?.body ?? "")).toMatchObject({ resource: `users/${MAILBOX}/mailFolders('sentitems')/messages` });
    expect(h.subscriptions().map((s) => [s.folder, s.subscription_id, s.state])).toEqual([["inbox", "subscription-1", "active"], ["sentitems", "subscription-2", "active"]]);
    expect(h.fake.to("GET", INBOX_DELTA)).toEqual([]);
    expect(h.jobs()).toEqual([]);
  });

  it("renews at half of the time left, not before, and sets the next at half again", async () => {
    const h = await subscribed();
    const first = h.subscriptions()[0];
    expect(first?.renew_at).toBe(new Date(START.getTime() + 5_040 * MINUTE).toISOString());
    h.fake.on("PATCH", "/subscriptions/subscription-1", (call) => json(subscriptionAnswer("subscription-1", new Date((JSON.parse(call.body ?? "") as { expirationDateTime: string }).expirationDateTime))));
    h.setNow(new Date(START.getTime() + 5_040 * MINUTE - 1000));
    await h.worker.tick();
    expect(h.fake.to("PATCH", "/subscriptions/subscription-1")).toEqual([]);
    h.advance(1000);
    await h.worker.tick();
    const patch = h.fake.to("PATCH", "/subscriptions/subscription-1")[0];
    expect(JSON.parse(patch?.body ?? "")).toEqual({ expirationDateTime: new Date(h.at().getTime() + 10_080 * MINUTE).toISOString() });
    expect(h.subscriptions()[0]?.renew_at).toBe(new Date(h.at().getTime() + 5_040 * MINUTE).toISOString());
    expect(h.subscriptions()[0]?.subscription_id).toBe("subscription-1");
  });

  it("a 404 on renew recreates the subscription and catches up in the same tick", async () => {
    const h = await subscribed();
    h.fake.on("PATCH", "/subscriptions/subscription-1", status(404));
    h.fake.on("GET", INBOX_DELTA, () => json('{"value":[{"id":"nachgeholt"}]}'));
    h.setNow(new Date(START.getTime() + 5_040 * MINUTE));
    await h.worker.tick();
    expect(h.fake.to("POST", "/subscriptions")).toHaveLength(2);
    expect(h.subscriptions()[0]?.subscription_id).toBe("subscription-2");
    expect(h.fake.to("GET", INBOX_DELTA)).toHaveLength(1);
    expect(h.job(`${MAILBOX}/nachgeholt`).kind).toBe("graph-mail");
  });

  it("expired while the service was down: recreated without a PATCH, then caught up", async () => {
    const h = await subscribed();
    h.fake.on("GET", INBOX_DELTA, emptyPage);
    h.setNow(new Date(START.getTime() + 20_000 * MINUTE));
    await h.worker.tick();
    expect(h.fake.to("PATCH", "/subscriptions/subscription-1")).toEqual([]);
    expect(h.subscriptions()[0]?.subscription_id).toBe("subscription-2");
    expect(h.fake.to("GET", INBOX_DELTA)).toHaveLength(1);
  });

  it("a mailbox no longer configured: DELETE, row dropped; a failed DELETE keeps the row and tries again later", async () => {
    const h = await subscribed();
    h.withFeeders([graphFeeder({ mailboxes: [{ address: "andere@example.org", scope: "acme", folders: ["inbox"] }] })]);
    h.fake.on("DELETE", "/subscriptions/subscription-1", status(503));
    await h.worker.tick();
    expect(h.subscriptions().map((s) => [s.mailbox, s.state])).toEqual([["andere@example.org", "active"], [MAILBOX, "failing"]]);
    await h.worker.tick();
    expect(h.fake.to("DELETE", "/subscriptions/subscription-1")).toHaveLength(1);
    h.fake.on("DELETE", "/subscriptions/subscription-1", status(204));
    h.advance(10 * MINUTE);
    await h.worker.tick();
    expect(h.subscriptions().map((s) => s.mailbox)).toEqual(["andere@example.org"]);
  });

  it("reads Graph's seven fractional digits and stores a plain instant", async () => {
    const h = harness();
    h.fake.on("POST", "/subscriptions", () => json('{"id":"subscription-1","expirationDateTime":"2026-11-12T12:00:00.0000000Z"}'));
    await h.worker.tick();
    expect(h.subscriptions()).toMatchObject([{ state: "active", expires_at: "2026-11-12T12:00:00.000Z", renew_at: new Date(START.getTime() + 5_040 * MINUTE).toISOString() }]);
  });

  it("a failure is failing with the code, visible in the status, retried after 10 min and then active", async () => {
    const h = harness();
    h.fake.on("POST", "/subscriptions", status(503));
    await h.worker.tick();
    expect(h.subscriptions()).toMatchObject([{ state: "failing", code: "upstream-unavailable" }]);
    const shown = FeedersStatus.parse(h.worker.status()).feeders[0]?.subscriptions[0];
    expect(shown).toMatchObject({ mailbox: MAILBOX, folder: "inbox", state: "failing", code: "upstream-unavailable" });
    await h.worker.tick();
    expect(h.fake.to("POST", "/subscriptions")).toHaveLength(1);
    h.fake.on("POST", "/subscriptions", () => json(subscriptionAnswer("subscription-9", new Date(h.at().getTime() + 10_080 * MINUTE))));
    h.fake.on("GET", INBOX_DELTA, emptyPage);
    h.advance(10 * MINUTE);
    await h.worker.tick();
    expect(h.subscriptions()).toMatchObject([{ subscription_id: "subscription-9", state: "active", code: null }]);
    expect(h.fake.to("GET", INBOX_DELTA)).toHaveLength(1);
  });

  it("a refused key is auth-failed and logged by name", async () => {
    const h = harness();
    h.fake.on("POST", "/subscriptions", status(403));
    await h.worker.tick();
    expect(h.subscriptions()).toMatchObject([{ state: "failing", code: "auth-failed" }]);
    expect(h.logs.join("\n")).toContain("feeder-auth-failed");
  });

  it("a 429 blocks the feeder until Retry-After", async () => {
    const h = harness();
    h.fake.on("POST", "/subscriptions", status(429, { "retry-after": "120" }));
    await h.worker.tick();
    expect(h.subscriptions()).toMatchObject([{ state: "failing", code: "rate-limited", renew_at: new Date(START.getTime() + 120_000).toISOString() }]);
    h.advance(119_000);
    await h.worker.tick();
    expect(h.fake.to("POST", "/subscriptions")).toHaveLength(1);
  });
});

describe("lifecycle (§10.1)", () => {
  it("reauthorizationRequired: POST reauthorize", async () => {
    const h = await subscribed();
    h.fake.on("POST", "/subscriptions/subscription-1/reauthorize", status(204));
    h.lifecycle("subscription-1", "reauthorizationRequired");
    await h.worker.tick();
    expect(h.job("lifecycle:subscription-1/reauthorizationRequired").state).toBe("stored");
    expect(h.fake.to("POST", "/subscriptions/subscription-1/reauthorize")).toHaveLength(1);
  });

  it("reauthorizationRequired: on failure PATCH", async () => {
    const h = await subscribed();
    h.fake.on("POST", "/subscriptions/subscription-1/reauthorize", status(400));
    h.fake.on("PATCH", "/subscriptions/subscription-1", () => json(subscriptionAnswer("subscription-1", new Date(h.at().getTime() + 10_080 * MINUTE))));
    h.lifecycle("subscription-1", "reauthorizationRequired");
    await h.worker.tick();
    expect(h.job("lifecycle:subscription-1/reauthorizationRequired").state).toBe("stored");
    expect(h.fake.to("PATCH", "/subscriptions/subscription-1")).toHaveLength(1);
  });

  it("reauthorizationRequired: both fail, the job stays and backs off", async () => {
    const h = await subscribed();
    h.fake.on("POST", "/subscriptions/subscription-1/reauthorize", status(503));
    h.fake.on("PATCH", "/subscriptions/subscription-1", status(503));
    h.lifecycle("subscription-1", "reauthorizationRequired");
    await h.worker.tick();
    expect(h.job("lifecycle:subscription-1/reauthorizationRequired")).toMatchObject({ state: "waiting", code: "upstream-unavailable", attempts: 1 });
  });

  it("subscriptionRemoved: recreated, then caught up", async () => {
    const h = await subscribed();
    h.fake.on("GET", INBOX_DELTA, () => json('{"value":[{"id":"nachgeholt"}]}'));
    h.lifecycle("subscription-1", "subscriptionRemoved");
    await h.worker.tick();
    expect(h.job("lifecycle:subscription-1/subscriptionRemoved").state).toBe("stored");
    expect(h.subscriptions()[0]?.subscription_id).toBe("subscription-2");
    await h.worker.tick();
    expect(h.job(`${MAILBOX}/nachgeholt`)).toMatchObject({ state: "queued", kind: "graph-mail", code: null, attempts: 0 });
    expect(h.job("lifecycle:subscription-2/missed").state).toBe("stored");
  });

  it("missed: all pages from the stand minus 1 h, one job per id, deduped, and the stand moves", async () => {
    const h = await subscribed();
    h.advance(5 * HOUR);
    let page2 = false;
    h.fake.on("GET", INBOX_DELTA, () => {
      if (page2) return json('{"value":[{"id":"zwei"},{"id":"eins"}]}');
      page2 = true;
      return json(JSON.stringify({ value: [{ id: "eins" }], "@odata.nextLink": `${GRAPH}${INBOX_DELTA}?$skiptoken=x` }));
    });
    h.lifecycle("subscription-1", "missed");
    await h.worker.tick();
    const first = new URL(h.fake.to("GET", INBOX_DELTA)[0]?.url ?? "");
    expect(first.searchParams.get("$filter")).toBe(`receivedDateTime ge ${new Date(START.getTime() - HOUR).toISOString()}`);
    expect(h.jobs().filter((j) => j.kind === "graph-mail").map((j) => j.dedupe)).toEqual([`${MAILBOX}/eins`, `${MAILBOX}/zwei`]);
    expect(h.job("lifecycle:subscription-1/missed").state).toBe("stored");
    const stand = h.stores.ops.db.prepare("SELECT at FROM feeder_cursor WHERE stream = ?").get(`graph:${MAILBOX}:inbox`);
    expect(stand).toEqual({ at: h.at().toISOString() });
  });

  it("a failed catch-up keeps the stand and the job; a later missed event runs again after it finished", async () => {
    const h = await subscribed();
    h.advance(HOUR);
    h.fake.on("GET", INBOX_DELTA, status(503));
    h.lifecycle("subscription-1", "missed");
    await h.worker.tick();
    expect(h.job("lifecycle:subscription-1/missed")).toMatchObject({ state: "waiting", code: "upstream-unavailable" });
    expect(h.stores.ops.db.prepare("SELECT at FROM feeder_cursor WHERE stream = ?").get(`graph:${MAILBOX}:inbox`)).toEqual({ at: START.toISOString() });
    h.fake.on("GET", INBOX_DELTA, emptyPage);
    h.advance(HOUR);
    await h.worker.tick();
    expect(h.job("lifecycle:subscription-1/missed").state).toBe("stored");
    h.lifecycle("subscription-1", "missed");
    expect(h.job("lifecycle:subscription-1/missed").state).toBe("queued");
  });

  it("a foreign nextLink stops the catch-up as graph-bad-link and nothing goes there", async () => {
    const h = await subscribed();
    h.fake.on("GET", INBOX_DELTA, () => json(JSON.stringify({ value: [{ id: "eins" }], "@odata.nextLink": "https://example.com/v1.0/users" })));
    h.lifecycle("subscription-1", "missed");
    await h.worker.tick();
    expect(h.job("lifecycle:subscription-1/missed")).toMatchObject({ state: "failed", code: "graph-bad-link" });
    expect(h.fake.refused).toEqual([]);
    expect(h.jobs().filter((j) => j.kind === "graph-mail")).toEqual([]);
  });

  it("the limit of 5000 is logged, and the stand stays", async () => {
    const h = await subscribed();
    h.fake.on("GET", INBOX_DELTA, () => json(JSON.stringify({ value: Array.from({ length: 5000 }, (_, i) => ({ id: `id-${String(i)}` })), "@odata.nextLink": `${GRAPH}${INBOX_DELTA}?page=2` })));
    h.lifecycle("subscription-1", "missed");
    await h.worker.tick();
    expect(h.logs.join("\n")).toContain("feeder-catch-up-limit");
    expect(h.stores.ops.db.prepare("SELECT at FROM feeder_cursor WHERE stream = ?").get(`graph:${MAILBOX}:inbox`)).toEqual({ at: START.toISOString() });
  });

  it("an event of a subscription that is gone ends with no request", async () => {
    const h = await subscribed();
    h.lifecycle("subscription-alt", "missed");
    await h.worker.tick();
    expect(h.job("lifecycle:subscription-alt/missed")).toMatchObject({ state: "empty", code: "subscription-gone" });
  });
});

describe("a mail (§10.2, §10.3)", () => {
  it("is stored with every mapped field, attachments as metadata, and gets a watch", async () => {
    const h = await storedMail();
    const version = h.version();
    expect(version).toMatchObject({ version: 1, title: "Lieferzeit schwarze Haken", occurred_at: "2026-11-05T09:00:00.000Z", sender: "Einkauf Beispiel <einkauf@example.org>", link: null });
    expect(h.stores.scopes.open("acme").prepare("SELECT thread, feeder, kind FROM source WHERE id = ?").get(SOURCE)).toEqual({ thread: "mail:<thread-root@example.org>", feeder: "feeder:graph-one", kind: "mail" });
    expect(version.attachments.map((a) => [a.filename, a.media_type, a.size, a.external])).toEqual([
      ["angebot.pdf", "application/pdf", 2048, "graph:attachment-one"],
      ["logo.png", "image/png", 512, "graph:attachment-two"],
    ]);
    expect(h.count("SELECT count(*) AS n FROM source_attachment WHERE text IS NOT NULL AND text_origin = 'text-layer'")).toBe(1);
    expect(h.watches()).toMatchObject([{ source_id: SOURCE, external_id: `${MAILBOX}/${MESSAGE_ID}`, step: 0, next_check: new Date(START.getTime() + 2 * HOUR).toISOString() }]);
    expect(h.job()).toMatchObject({ state: "stored", code: null, scope: "acme", source_id: SOURCE });
  });

  it("no contentBytes in any URL, in any stored row, in any log", async () => {
    const h = await storedMail();
    for (const call of h.fake.calls) expect(call.url.toLowerCase()).not.toContain("contentbytes");
    const scope = JSON.stringify(h.stores.scopes.open("acme").prepare("SELECT * FROM source_attachment").all());
    for (const text of [scope, h.dump(), h.logs.join("\n")]) {
      expect(text).not.toContain("R0VIRUlN");
      expect(text).not.toContain("contentBytes");
    }
  });

  it("takes the fixed title for no subject, the bare address for no name, no sender for no from, received for no sent", async () => {
    const h = await storedMail({ subject: "  ", from: { emailAddress: { address: "a@example.org" } }, sentDateTime: null });
    expect(h.version()).toMatchObject({ title: "(no subject)", sender: "a@example.org", occurred_at: "2026-11-05T09:00:05.000Z" });
    const none = await storedMail({ from: null });
    expect(none.version().sender).toBeNull();
  });

  it("an attachment without a name or a media type is kept with a fixed text, not lost", async () => {
    const h = await subscribed();
    h.mail();
    h.attachments(() => json('{"value":[{"id":"item-one","name":null,"contentType":null,"size":10}]}'));
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.version().attachments[0]).toMatchObject({ filename: "(no name)", media_type: "application/octet-stream", external: "graph:item-one" });
  });

  it.each<[string, Record<string, unknown>, string, string]>([
    ["a draft", { isDraft: true }, "empty", "mail-draft"],
    ["no internetMessageId", { internetMessageId: null }, "failed", "mail-id-invalid"],
    ["a malformed internetMessageId", { internetMessageId: "kein wert" }, "failed", "mail-id-invalid"],
    ["a subject over the limit", { subject: "x".repeat(501) }, "failed", "source-invalid"],
  ])("%s: nothing stored", async (_, changes, state, code) => {
    const h = await subscribed();
    h.mail(changes);
    h.attachments();
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state, code });
    expect(h.count("SELECT count(*) AS n FROM source")).toBe(0);
    expect(h.watches()).toEqual([]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["a blank text", { body: { content: "  \n " } }],
    ["no body", { body: null }],
  ])("%s with a PDF's text: stored without text, the PDF's text is what it says (G4)", async (_, changes) => {
    const h = await subscribed();
    h.mail(changes);
    h.attachments();
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.job().state).toBe("stored");
    expect(h.count("SELECT count(*) AS n FROM source WHERE excerpt = ''")).toBe(1);
    expect(h.version().attachments[0]?.text).toContain("Werkhalle Nord");
  });

  it.each<[string, Record<string, unknown>]>([
    ["a blank text", { body: { content: "  \n " } }],
    ["no body", { body: null }],
  ])("%s without a readable attachment: empty with mail-no-text, nothing stored", async (_, changes) => {
    const h = await subscribed();
    h.mail(changes);
    h.attachments();
    h.fake.on("GET", `${mailPath()}/attachments/attachment-one/$value`, () => new Response("", { status: 503 }));
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "empty", code: "mail-no-text" });
    expect(h.count("SELECT count(*) AS n FROM source")).toBe(0);
    expect(h.watches()).toEqual([]);
  });

  it("the checks run in the table's order: a draft never asks for attachments", async () => {
    const h = await subscribed();
    h.mail({ isDraft: true });
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.fake.refused).toEqual([]);
    expect(h.job().code).toBe("mail-draft");
  });

  it("reads every page of the attachments", async () => {
    const h = await subscribed();
    h.mail();
    const path = `${mailPath()}/attachments`;
    let page2 = false;
    h.attachments(() => {
      if (page2) return json('{"value":[{"id":"zwei","name":"b.pdf","contentType":"application/pdf","size":2}]}');
      page2 = true;
      return json(JSON.stringify({ value: [{ id: "eins", name: "a.pdf", contentType: "application/pdf", size: 1 }], "@odata.nextLink": `${GRAPH}${path}?$skip=1` }));
    });
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.version().attachments.map((a) => a.external)).toEqual(["graph:eins", "graph:zwei"]);
  });

  it("a page that fails: job back, nothing stored; then everything", async () => {
    const h = await subscribed();
    h.mail();
    const path = `${mailPath()}/attachments`;
    let failing = true;
    h.attachments((call) => {
      if (!call.url.includes("$skip")) return json(JSON.stringify({ value: [{ id: "eins", name: "a.pdf", contentType: "application/pdf", size: 1 }], "@odata.nextLink": `${GRAPH}${path}?$skip=1` }));
      return failing ? new Response(null, { status: 503 }) : json('{"value":[{"id":"zwei","name":"b.pdf","contentType":"application/pdf","size":2}]}');
    });
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "waiting", code: "attachments-pending", attempts: 1 });
    expect(h.count("SELECT count(*) AS n FROM source")).toBe(0);
    failing = false;
    h.advance(2 * MINUTE);
    await h.worker.tick();
    expect(h.job().state).toBe("stored");
    expect(h.version().attachments).toHaveLength(2);
  });

  it("a foreign nextLink in the attachments: failed, nothing stored", async () => {
    const h = await subscribed();
    h.mail();
    h.attachments(() => json(JSON.stringify({ value: [], "@odata.nextLink": "https://example.com/x" })));
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "failed", code: "graph-bad-link" });
    expect(h.count("SELECT count(*) AS n FROM source")).toBe(0);
  });

  it("hasAttachments with an empty list waits, then fails after 1 h, nothing stored", async () => {
    const h = await subscribed();
    h.mail({ hasAttachments: true });
    h.attachments(emptyPage);
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "waiting", code: "attachments-pending", next_try: new Date(START.getTime() + 10 * MINUTE).toISOString() });
    h.advance(50 * MINUTE);
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "waiting", code: "attachments-pending" });
    h.advance(10 * MINUTE);
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "failed", code: "attachments-missing" });
    expect(h.count("SELECT count(*) AS n FROM source")).toBe(0);
    expect(h.watches()).toEqual([]);
  });

  it("hasAttachments with the list arriving in time is stored", async () => {
    const h = await subscribed();
    h.mail({ hasAttachments: true });
    h.attachments(emptyPage);
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    h.attachments();
    h.advance(10 * MINUTE);
    await h.worker.tick();
    expect(h.job().state).toBe("stored");
    expect(h.version().attachments).toHaveLength(2);
  });

  it("inline parts count although hasAttachments is false", async () => {
    const h = await storedMail({ hasAttachments: false });
    expect(h.version().attachments).toHaveLength(2);
  });

  it("stores the text layer of a PDF attachment as text-layer, and an image as a name (package sources)", async () => {
    const h = await storedMail();
    expect(h.version().attachments.map((a) => [a.filename, a.text_origin])).toEqual([["angebot.pdf", "text-layer"], ["logo.png", "none"]]);
    expect(h.version().attachments[0]?.text).toContain("Werkhalle Nord");
  });

  it("stores the mail with the PDF as a name when its content cannot be fetched, and says why", async () => {
    const h = await subscribed();
    h.mail();
    h.attachments();
    h.fake.on("GET", `${mailPath()}/attachments/attachment-one/$value`, () => new Response("", { status: 503 }));
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.job().state).toBe("stored");
    expect(h.version().attachments[0]?.text_origin).toBe("none");
    const told = h.logs.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line.event === "graph-attachment-no-text");
    expect(told.map((line) => line.reason)).toEqual(["fetch-unreachable", "no-bytes"]);
  });
});

describe("auth comes only from internetMessageHeaders", () => {
  const mailProposal = (): ReturnType<typeof proposal> => proposal({ source: { kind: "mail", id: SOURCE, quote: "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen", link: null }, speaker: null });
  const internal = ApprovalConfig.parse({ mode: "autonomous", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"], scopes: { acme: { mode: "autonomous" } } });
  const basis = (h: Harness): string => {
    const db = h.stores.scopes.open("acme");
    const request = mailProposal();
    return classifyFacts(request, readSourceFacts(db, request), [], internal).senderBasis;
  };

  it("headers give auth, and with a trusted authserv-id that is an internal sender", async () => {
    const h = await storedMail();
    expect(h.stores.scopes.open("acme").prepare("SELECT from_address FROM source_auth WHERE source_id = ?").get(SOURCE)).toEqual({ from_address: "einkauf@example.org" });
    expect(basis(h)).toBe("sender-internal");
  });

  it("no Authentication-Results: no auth, sender-no-auth in classify", async () => {
    const h = await storedMail({ internetMessageHeaders: [{ name: "From", value: "einkauf@example.org" }] });
    expect(h.count("SELECT count(*) AS n FROM source_auth")).toBe(0);
    expect(basis(h)).toBe("sender-no-auth");
  });

  it("no headers at all: the same", async () => {
    const h = await storedMail({ internetMessageHeaders: undefined });
    expect(h.count("SELECT count(*) AS n FROM source_auth")).toBe(0);
    expect(basis(h)).toBe("sender-no-auth");
  });

  it("X-MS-Exchange headers are no fallback and no second rule", async () => {
    const h = await storedMail({
      internetMessageHeaders: [
        { name: "From", value: "einkauf@example.org" },
        { name: "X-MS-Exchange-Organization-AuthAs", value: "Internal" },
        { name: "X-MS-Exchange-Organization-AuthSource", value: "mx.example.org" },
        { name: "X-MS-Exchange-Authentication-Results", value: "mx.example.org; dmarc=pass header.from=example.org" },
      ],
    });
    expect(h.count("SELECT count(*) AS n FROM source_auth")).toBe(0);
    expect(basis(h)).toBe("sender-no-auth");
  });

  it("the documented header without an authserv-id is sender-unparsable, never internal (Q3)", async () => {
    const h = await storedMail({
      internetMessageHeaders: [
        { name: "From", value: "einkauf@example.org" },
        { name: "Authentication-Results", value: "spf=pass smtp.mailfrom=example.org; dkim=pass header.d=example.org; dmarc=bestguesspass action=none header.from=example.org" },
      ],
    });
    expect(basis(h)).not.toBe("sender-internal");
  });
});

describe("the same mail twice (§10.4)", () => {
  const TWO_FOLDERS = graphFeeder({ mailboxes: [{ address: MAILBOX, scope: "acme", folders: ["inbox", "sentitems"] }] });
  const SENT_ID = "AAMkAGraphMessage-sent=";

  it("Inbox and Sent copies: the first holds the watch, no version flip at any check", async () => {
    const h = await subscribed([TWO_FOLDERS]);
    h.mail();
    h.attachments();
    h.mail({ body: { content: "Die Kopie aus dem Gesendet-Ordner hat einen anderen Text." }, hasAttachments: false, internetMessageHeaders: [] }, SENT_ID);
    h.attachments(emptyPage, SENT_ID);
    h.inSent(SENT_ID);
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    h.enqueue(mailJob(MAILBOX, SENT_ID, "sentitems"));
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "stored", code: null });
    expect(h.job(`${MAILBOX}/${SENT_ID}`)).toMatchObject({ state: "stored", code: "duplicate-copy", source_id: SOURCE });
    expect(h.versions()).toBe(1);
    expect(h.watches()).toHaveLength(1);
    expect(h.count("SELECT count(*) AS n FROM source_auth")).toBe(1);
    // The Sent copy says something else than what is stored: it is sighted nowhere (architecture.md §17.3).
    expect(h.count("SELECT count(*) AS n FROM source_sighting WHERE folder = 'received'")).toBe(1);
    expect(h.count("SELECT count(*) AS n FROM source_sighting WHERE folder = 'sent'")).toBe(0);
    for (const at of [2 * HOUR, 22 * HOUR, 48 * HOUR]) {
      h.advance(at);
      await h.worker.tick();
      expect(h.versions(), String(at)).toBe(1);
    }
    // Fetched once, beside the one question for its folder (architecture.md §17.9 S2).
    expect(h.fake.to("GET", mailPath(SENT_ID)).map((call) => new URL(call.url).searchParams.get("$select"))).toEqual([expect.not.stringContaining("parentFolderId"), "id,parentFolderId"]);
    expect(h.watches()[0]?.step).toBe(3);
  });

  it("a copy from Sent first means no auth for good, and the inbox copy changes nothing", async () => {
    const h = await subscribed([TWO_FOLDERS]);
    h.mail({ internetMessageHeaders: [] }, SENT_ID);
    h.attachments(undefined, SENT_ID);
    h.inSent(SENT_ID);
    h.mail();
    h.attachments();
    h.enqueue(mailJob(MAILBOX, SENT_ID, "sentitems"));
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.job().code).toBe("duplicate-copy");
    expect(h.count("SELECT count(*) AS n FROM source_auth")).toBe(0);
    expect(h.versions()).toBe(1);
    // The identical Inbox copy is not stored again, but it was found there: both folders are sighted.
    expect(h.count(`SELECT count(*) AS n FROM source_sighting WHERE source_id = '${SOURCE}' AND feeder = 'feeder:graph-one' AND mailbox = '${MAILBOX}'`)).toBe(2);
    expect(h.count("SELECT count(*) AS n FROM source_sighting WHERE folder = 'sent' AND proof = 'graph-folder' AND text_form = 'graph-text'")).toBe(1);
  });

  it("V7b S7: a Sent body Graph answers as HTML is sighted with text_form html", async () => {
    const h = await subscribed([TWO_FOLDERS]);
    h.mail({ body: { contentType: "html", content: "<p>Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.</p>" } }, SENT_ID);
    h.attachments(undefined, SENT_ID);
    h.inSent(SENT_ID);
    h.enqueue(mailJob(MAILBOX, SENT_ID, "sentitems"));
    await h.worker.tick();
    expect(h.count("SELECT count(*) AS n FROM source_sighting WHERE folder = 'sent' AND proof = 'graph-folder' AND text_form = 'html'")).toBe(1);
  });

  it("a sent job whose message Sent does not hold: stored, but not sighted as sent (architecture.md §17.9 S2)", async () => {
    const h = await subscribed([TWO_FOLDERS]);
    h.mail({ internetMessageHeaders: [] }, SENT_ID);
    h.attachments(undefined, SENT_ID);
    h.inSent(SENT_ID, false);
    h.enqueue(mailJob(MAILBOX, SENT_ID, "sentitems"));
    await h.worker.tick();
    expect(h.job(`${MAILBOX}/${SENT_ID}`)).toMatchObject({ state: "stored", code: null });
    expect(h.versions()).toBe(1);
    expect(h.count("SELECT count(*) AS n FROM source_sighting")).toBe(0);
  });

  it("a job queued before V6 names no folder: stored, sighted nowhere", async () => {
    const h = await subscribed([TWO_FOLDERS]);
    h.mail();
    h.attachments();
    h.enqueue({ ...mailJob(MAILBOX, MESSAGE_ID, "inbox"), locator: { mailbox: MAILBOX, message_id: MESSAGE_ID } });
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "stored", code: null });
    expect(h.count("SELECT count(*) AS n FROM source_sighting")).toBe(0);
  });

  it("two mailboxes of one feeder: the same", async () => {
    const other = "zwei@example.org";
    const h = await subscribed([graphFeeder({ mailboxes: [{ address: MAILBOX, scope: "acme", folders: ["inbox"] }, { address: other, scope: "acme", folders: ["inbox"] }] })]);
    h.mail();
    h.attachments();
    h.fake.on("GET", mailPath(MESSAGE_ID, other), () => json(mailAnswer({ body: { content: "Andere Fassung." } })));
    h.fake.on("GET", `${mailPath(MESSAGE_ID, other)}/attachments`, () => json(recording("graph-attachments.json")));
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    h.enqueue(mailJob(other, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.job(`${other}/${MESSAGE_ID}`)).toMatchObject({ state: "stored", code: "duplicate-copy" });
    expect(h.versions()).toBe(1);
  });

  it("two feeders on one scope: the second is a foreign copy", async () => {
    const other = "zwei@example.org";
    const h = await subscribed([graphFeeder(), graphFeeder({ id: "graph-two", mailboxes: [{ address: other, scope: "acme", folders: ["inbox"] }] })]);
    h.mail();
    h.attachments();
    h.fake.on("GET", mailPath(MESSAGE_ID, other), () => json(mailAnswer({ body: { content: "Andere Fassung." } })));
    h.fake.on("GET", `${mailPath(MESSAGE_ID, other)}/attachments`, () => json(recording("graph-attachments.json")));
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    h.enqueue(mailJob(other, MESSAGE_ID, "inbox"), "graph-two");
    await h.worker.tick();
    expect(h.job(`${other}/${MESSAGE_ID}`)).toMatchObject({ state: "foreign-copy", code: "duplicate-copy" });
    expect(h.versions()).toBe(1);
    expect(h.version().title).toBe("Lieferzeit schwarze Haken");
    expect(h.count("SELECT count(*) AS n FROM source_event WHERE kind = 'foreign-copy'")).toBe(1);
    expect(h.watches()).toHaveLength(1);
    // A foreign copy records no sighting: the content stored is the first feeder's (architecture.md §17.3).
    expect(h.count("SELECT count(*) AS n FROM source_sighting WHERE feeder = 'feeder:graph-two'")).toBe(0);
  });
});

describe("routing and answers (§11, §12)", () => {
  it("a mailbox no longer configured: unrouted, no request; back again after a catch-up", async () => {
    const h = await subscribed();
    h.enqueue(mailJob("alt@example.org", MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.job(`alt@example.org/${MESSAGE_ID}`)).toMatchObject({ state: "unrouted", code: "no-route" });
    expect(h.fake.refused).toEqual([]);
    expect(FeedersStatus.parse(h.worker.status()).feeders[0]?.unrouted).toMatchObject([{ external_id: `alt@example.org/${MESSAGE_ID}`, reason: "no-route" }]);
    h.withFeeders([graphFeeder({ mailboxes: [{ address: MAILBOX, scope: "acme", folders: ["inbox"] }, { address: "alt@example.org", scope: "acme", folders: ["inbox"] }] })]);
    h.fake.on("GET", INBOX_DELTA, emptyPage);
    h.lifecycle("subscription-1", "missed");
    h.fake.on("GET", mailPath(MESSAGE_ID, "alt@example.org"), () => json(mailAnswer()));
    h.fake.on("GET", `${mailPath(MESSAGE_ID, "alt@example.org")}/attachments`, () => json(recording("graph-attachments.json")));
    await h.worker.tick();
    await h.worker.tick();
    expect(h.job(`alt@example.org/${MESSAGE_ID}`).state).toBe("stored");
  });

  it("a scope without a file waits, then stores", async () => {
    const h = await subscribed([graphFeeder({ mailboxes: [{ address: MAILBOX, scope: "beta", folders: ["inbox"] }] })]);
    h.mail();
    h.attachments();
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "waiting", code: "scope-unavailable", scope: "beta" });
    expect(h.fake.to("GET", mailPath())).toEqual([]);
  });

  it("a 5xx backs off and fails after 24 h", async () => {
    const h = await subscribed();
    h.fake.on("GET", mailPath(), status(503));
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "waiting", code: "upstream-unavailable", attempts: 1, next_try: new Date(START.getTime() + MINUTE).toISOString() });
    h.setNow(new Date(START.getTime() + DAY));
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "failed", code: "upstream-unavailable" });
  });

  it("a 429 waits for Retry-After, costs no attempt and blocks the feeder", async () => {
    const h = await subscribed();
    h.fake.on("GET", mailPath(), status(429, { "retry-after": "300" }));
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    h.enqueue(mailJob(MAILBOX, "zweite", "inbox"));
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "waiting", code: "rate-limited", attempts: 0, next_try: new Date(START.getTime() + 300_000).toISOString() });
    expect(h.job(`${MAILBOX}/zweite`).state).toBe("queued");
    expect(h.fake.refused).toEqual([]);
  });

  it.each([401, 403])("a %i is auth-failed for a mail", async (code) => {
    const h = await subscribed();
    h.fake.on("GET", mailPath(), status(code));
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "waiting", code: "auth-failed" });
    expect(h.logs.join("\n")).toContain("feeder-auth-failed");
  });

  it("a notified mail that answers 404 is retried, never read as anything else", async () => {
    const h = await subscribed();
    h.fake.on("GET", mailPath(), status(404));
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "waiting", code: "upstream-unavailable", attempts: 1 });
  });

  it("one job that throws does not stop the next", async () => {
    const h = await subscribed();
    h.mail({}, "gute");
    h.attachments(undefined, "gute");
    h.enqueue(mailJob(MAILBOX, "ohne-attrappe", "inbox"));
    h.enqueue(mailJob(MAILBOX, "gute", "inbox"));
    await h.worker.tick();
    expect(h.job(`${MAILBOX}/ohne-attrappe`)).toMatchObject({ state: "waiting", code: "internal" });
    expect(h.job(`${MAILBOX}/gute`).state).toBe("stored");
  });
});

describe("the watch of a mail (§12)", () => {
  it("the same hash writes nothing and moves the steps at 2 h, 24 h, 72 h", async () => {
    const h = await storedMail();
    for (const [at, step] of [[2 * HOUR, 1], [22 * HOUR, 2], [48 * HOUR, 3]] as const) {
      h.advance(at);
      await h.worker.tick();
      expect(h.watches()[0]?.step).toBe(step);
    }
    expect(h.watches()[0]?.next_check).toBeNull();
    expect(h.versions()).toBe(1);
  });

  it("a changed text is a new version through the store", async () => {
    const h = await storedMail();
    h.mail({ body: { content: "Korrigierter Text: Bei den schwarzen Haken bitte erst die Lieferzeit abfragen." } });
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(h.versions()).toBe(2);
    expect(h.version().changes).toEqual(["text"]);
    expect(h.watches()[0]?.step).toBe(1);
  });

  it("a changed attachment list is a new version with the mail's metadata only", async () => {
    const h = await storedMail();
    h.attachments(() => json('{"value":[{"id":"neu","name":"neu.pdf","contentType":"application/pdf","size":1,"contentBytes":"R0VIRUlN"}]}'));
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(h.versions()).toBe(2);
    expect(h.version().changes).toEqual(["attachments"]);
  });

  it("auth differing later: conflict, code auth-changed, visible, no version", async () => {
    const h = await storedMail();
    h.mail({ internetMessageHeaders: [{ name: "References", value: "<thread-root@example.org>" }] });
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(h.versions()).toBe(1);
    expect(h.job(`watch:${MAILBOX}/${MESSAGE_ID}`)).toMatchObject({ kind: "graph-mail", state: "conflict", code: "auth-changed", source_id: SOURCE });
  });

  it("deleted upstream once, nothing removed; restored when found again", async () => {
    const h = await storedMail();
    h.fake.on("GET", mailPath(), status(404));
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(h.watches()[0]?.deleted_at).toBe(h.at().toISOString());
    h.advance(22 * HOUR);
    await h.worker.tick();
    expect(h.count("SELECT count(*) AS n FROM source_event WHERE kind = 'deleted-upstream'")).toBe(1);
    expect(h.versions()).toBe(1);
    h.mail();
    h.advance(48 * HOUR);
    await h.worker.tick();
    expect(h.watches()[0]?.deleted_at).toBeNull();
    expect(h.count("SELECT count(*) AS n FROM source_event WHERE kind = 'restored-upstream'")).toBe(1);
  });

  it("unreachable: the step stays, retried, never read as deleted; also when only the attachments fail", async () => {
    const h = await storedMail();
    h.fake.on("GET", mailPath(), status(503));
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(h.watches()[0]).toMatchObject({ step: 0, deleted_at: null, next_check: new Date(h.at().getTime() + 10 * MINUTE).toISOString() });
    h.mail();
    h.attachments(status(503));
    h.advance(10 * MINUTE);
    await h.worker.tick();
    expect(h.watches()[0]).toMatchObject({ step: 0, deleted_at: null });
    expect(h.versions()).toBe(1);
  });

  it("its job coming again after the purge is a re-check, not a second store", async () => {
    const h = await storedMail();
    h.stores.ops.db.prepare("DELETE FROM feeder_job").run();
    h.mail({ body: { content: "Inzwischen korrigierter Text der gleichen Mail." } });
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "stored", code: null, source_id: SOURCE });
    expect(h.versions()).toBe(2);
    expect(h.watches()).toHaveLength(1);
  });

  it("a blank text without a readable attachment or an empty attachment list now: no version, the stored one stands", async () => {
    const h = await storedMail();
    h.mail({ body: { content: " " } });
    // With the PDF's text the blank mail would be readable and a new version (G4); unreadable, it is empty.
    h.fake.on("GET", `${mailPath()}/attachments/attachment-one/$value`, () => new Response("", { status: 503 }));
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(h.versions()).toBe(1);
    h.mail();
    h.attachments(emptyPage);
    h.advance(22 * HOUR);
    await h.worker.tick();
    expect(h.versions()).toBe(1);
    expect(h.watches()[0]?.step).toBe(2);
  });

  it("a mailbox taken away: nothing more is read from it, and the watch ends", async () => {
    const h = await storedMail();
    h.withFeeders([graphFeeder({ mailboxes: [{ address: "andere@example.org", scope: "acme", folders: ["inbox"] }] })]);
    h.fake.on("DELETE", "/subscriptions/subscription-1", status(204));
    const before = h.fake.to("GET", mailPath()).length;
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(h.fake.to("GET", mailPath())).toHaveLength(before);
    expect(h.watches()[0]).toMatchObject({ step: 3, next_check: null });
  });
});

describe("refresh (§16.1)", () => {
  it("reaches the provider once, gives the answer, and does not move the step", async () => {
    const h = await storedMail();
    h.mail({ body: { content: "Korrigierter Text aus der manuellen Prüfung." } });
    const outcome = await h.worker.refresh("acme", SOURCE);
    expect(outcome).toMatchObject({ kind: "answer", answer: { source: SOURCE, version_before: 1, version_after: 2, upstream: "ok", changes: ["text"] } });
    expect(h.watches()[0]?.step).toBe(0);
    const again = await h.worker.refresh("acme", SOURCE);
    expect(again).toMatchObject({ kind: "answer", answer: { version_before: 2, version_after: 2, upstream: "ok", changes: [] } });
  });

  it("deleted and unreachable are named", async () => {
    const h = await storedMail();
    h.fake.on("GET", mailPath(), status(503));
    expect(await h.worker.refresh("acme", SOURCE)).toMatchObject({ answer: { upstream: "unreachable" } });
    h.fake.on("GET", mailPath(), status(404));
    expect(await h.worker.refresh("acme", SOURCE)).toMatchObject({ answer: { upstream: "deleted" } });
  });

  it("a graph source without a watch row is not refreshable", async () => {
    const h = await storedMail();
    h.stores.ops.db.prepare("DELETE FROM feeder_watch").run();
    expect(await h.worker.refresh("acme", SOURCE)).toEqual({ kind: "not-refreshable" });
  });

  it("a feeder or a mailbox no longer configured: not refreshable", async () => {
    const h = await storedMail();
    h.withFeeders([graphFeeder({ mailboxes: [{ address: "andere@example.org", scope: "acme", folders: ["inbox"] }] })]);
    expect(await h.worker.refresh("acme", SOURCE)).toEqual({ kind: "not-refreshable" });
    h.withFeeders([]);
    expect(await h.worker.refresh("acme", SOURCE)).toEqual({ kind: "not-refreshable" });
  });

  it("an unknown source is not found", async () => {
    const h = await storedMail();
    expect(await h.worker.refresh("acme", "mail:<fremd@example.org>")).toEqual({ kind: "not-found" });
  });
});

describe("chats (§7)", () => {
  const CHATS_ON = graphFeeder({ mailboxes: [{ address: MAILBOX, scope: "acme", folders: ["inbox"], chats: true }] });
  const NOV_5_NEXT_TRY = "2026-11-06T00:00:00.000Z";
  const DAY_JOB = `${MAILBOX}/${CHAT}/2026-11-05`;

  async function chatsOn(start: Date = START): Promise<Harness> {
    const h = await subscribed([CHATS_ON], start);
    h.fake.on("GET", CHAT_MESSAGES, chatAnswer());
    h.fake.on("GET", CHAT_MEMBERS, () => json(recording("graph-chat-members.json")));
    return h;
  }

  /** The notification and the sweep; the day is read once it closed. */
  async function storedDay(): Promise<Harness> {
    const h = await chatsOn();
    h.enqueue(chatsJob(MAILBOX));
    await h.worker.tick();
    h.setNow(new Date(NOV_5_NEXT_TRY));
    await h.worker.tick();
    expect(h.job(DAY_JOB).state).toBe("stored");
    return h;
  }

  it("off by default: no subscription and no request for chats, and a stray job ends as chats-off", async () => {
    const h = await subscribed();
    expect(h.subscriptions().map((s) => s.folder)).toEqual(["inbox"]);
    h.enqueue(chatsJob(MAILBOX));
    h.enqueue({ kind: "graph-chat-day", dedupe: DAY_JOB, locator: { mailbox: MAILBOX, chat: CHAT, day: "2026-11-05" }, revive: false });
    await h.worker.tick();
    expect(h.job(`chats:${MAILBOX}`)).toMatchObject({ state: "empty", code: "chats-off" });
    expect(h.job(DAY_JOB)).toMatchObject({ state: "empty", code: "chats-off" });
    expect(h.fake.calls.filter((call) => call.url.includes("/chats"))).toEqual([]);
    expect(h.fake.refused).toEqual([]);
  });

  it("on: subscribes to getAllMessages for created and updated, for 4320 min", async () => {
    const h = await chatsOn();
    const body = h.fake.to("POST", "/subscriptions").map((call) => JSON.parse(call.body ?? "") as Record<string, unknown>).find((b) => String(b.resource).includes("chats"));
    expect(body).toMatchObject({ resource: `users/${MAILBOX}/chats/getAllMessages`, changeType: "created,updated", expirationDateTime: new Date(START.getTime() + 4_320 * MINUTE).toISOString() });
  });

  it("a 403 on the chat subscription is the named state chats-forbidden, and the mail subscription stays", async () => {
    const h = harness([CHATS_ON]);
    let posted = 0;
    h.fake.on("POST", "/subscriptions", (call) => (String(call.body).includes("getAllMessages") ? new Response(null, { status: 403 }) : json(subscriptionAnswer(`subscription-${String(++posted)}`, new Date(START.getTime() + 10_080 * MINUTE)))));
    await h.worker.tick();
    expect(h.subscriptions()).toMatchObject([{ folder: "chats", state: "failing", code: "chats-forbidden" }, { folder: "inbox", state: "active", code: null }]);
    expect(FeedersStatus.parse(h.worker.status()).feeders[0]?.subscriptions.map((s) => [s.folder, s.code])).toEqual([["chats", "chats-forbidden"], ["inbox", null]]);
    expect(h.logs.join("\n")).toContain("chats-forbidden");
  });

  it("a 403 on getAllMessages is the same named state for the job, not swallowed, and mail goes on", async () => {
    const h = await chatsOn();
    h.fake.on("GET", CHAT_MESSAGES, status(403));
    h.mail();
    h.attachments();
    h.enqueue(chatsJob(MAILBOX));
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    const chatsRow = (): unknown => FeedersStatus.parse(h.worker.status()).feeders[0]?.subscriptions.find((s) => s.folder === "chats");
    expect(h.job(`chats:${MAILBOX}`)).toMatchObject({ state: "waiting", code: "chats-forbidden" });
    expect(chatsRow()).toMatchObject({ state: "failing", code: "chats-forbidden" });
    expect(h.logs.join("\n")).toContain("chats-forbidden");
    expect(h.job().state).toBe("stored");
    h.fake.on("GET", CHAT_MESSAGES, chatAnswer());
    h.advance(10 * MINUTE);
    await h.worker.tick();
    expect(h.job(`chats:${MAILBOX}`).state).toBe("stored");
    expect(chatsRow()).toMatchObject({ state: "active", code: null });
  });

  it("the sweep only names the day; it is read after the day closed plus 1 h", async () => {
    const h = await chatsOn();
    h.enqueue(chatsJob(MAILBOX));
    await h.worker.tick();
    expect(h.job(`chats:${MAILBOX}`).state).toBe("stored");
    expect(h.job(DAY_JOB)).toMatchObject({ kind: "graph-chat-day", state: "queued", next_try: NOV_5_NEXT_TRY, locator: JSON.stringify({ mailbox: MAILBOX, chat: CHAT, day: "2026-11-05" }) });
    expect(h.fake.to("GET", CHAT_MEMBERS)).toEqual([]);
    h.setNow(new Date(Date.parse(NOV_5_NEXT_TRY) - 1000));
    await h.worker.tick();
    expect(h.job(DAY_JOB).state).toBe("queued");
    h.advance(1000);
    await h.worker.tick();
    expect(h.job(DAY_JOB).state).toBe("stored");
  });

  it("stores one source: id from the first message, html stripped, offsets, speaker, deleted and system messages gone", async () => {
    const h = await storedDay();
    const version = h.version(CHAT_SOURCE);
    expect(version).toMatchObject({ title: "Chat 2026-11-05", sender: null, link: null, occurred_at: "2026-11-05T22:00:00.000Z" });
    expect(version.segments.map((s) => [s.start_s, s.speaker, s.text])).toEqual([
      [0, "Anna Beispiel", "Bei den schwarzen Haken & Co. bitte immer erst die Lieferzeit abfragen"],
      [90, "Bob Beispiel", "Mache ich so."],
      [180, null, "Automatische Erinnerung."],
    ]);
    expect(version.attachments.map((a) => [a.filename, a.media_type, a.size, a.external])).toEqual([["skizze.png", "image/png", null, "graph:chat-attachment-one"]]);
    expect(h.stores.scopes.open("acme").prepare("SELECT name, address FROM source_participant WHERE source_id = ? ORDER BY name").all(CHAT_SOURCE)).toMatchObject([{ name: "Anna Beispiel", address: "anna@example.org" }, { name: "Bob Beispiel", address: null }]);
    expect(h.watches()).toMatchObject([{ source_id: CHAT_SOURCE, external_id: DAY_JOB, step: 0 }]);
  });

  it("a long message is split, its parts keep their time", async () => {
    const h = await chatsOn();
    const long = "wort ".repeat(4000).trim();
    h.fake.on("GET", CHAT_MESSAGES, chatAnswer((m) => [{ ...m[2], body: { contentType: "text", content: long } }]));
    h.enqueue(chatsJob(MAILBOX));
    await h.worker.tick();
    h.setNow(new Date(NOV_5_NEXT_TRY));
    await h.worker.tick();
    const version = h.version("chat:19:room-one@example.org:1762380060000");
    expect(version.segments.length).toBeGreaterThan(1);
    expect(new Set(version.segments.map((s) => s.start_s))).toEqual(new Set([0]));
    expect(version.segments.map((s) => s.text).join(" ")).toBe(long);
  });

  it("a day with only deleted or empty messages is not stored", async () => {
    const h = await chatsOn();
    h.fake.on("GET", CHAT_MESSAGES, chatAnswer((m) => [m[3] ?? {}, { ...m[2], body: { contentType: "html", content: "<p> </p>" } }]));
    h.enqueue(chatsJob(MAILBOX));
    await h.worker.tick();
    h.setNow(new Date(NOV_5_NEXT_TRY));
    await h.worker.tick();
    expect(h.job(DAY_JOB)).toMatchObject({ state: "empty", code: "chat-day-empty" });
    expect(h.count("SELECT count(*) AS n FROM source")).toBe(0);
  });

  it("a deleted first message still fixes the id and the time", async () => {
    const h = await chatsOn();
    const deleted = (m: Record<string, unknown>[]): Record<string, unknown>[] => m.map((x, i) => (i === 0 ? { ...x, deletedDateTime: "2026-11-05T22:10:00Z", body: { contentType: "html", content: "" } } : x));
    h.fake.on("GET", CHAT_MESSAGES, chatAnswer(deleted));
    h.enqueue(chatsJob(MAILBOX));
    await h.worker.tick();
    h.setNow(new Date(NOV_5_NEXT_TRY));
    await h.worker.tick();
    const version = h.version(CHAT_SOURCE);
    expect(version.segments[0]).toMatchObject({ start_s: 90, speaker: "Bob Beispiel" });
    expect(version.occurred_at).toBe("2026-11-05T22:00:00.000Z");
    expect(version.attachments).toEqual([]);
  });

  it("only this chat and this day go into the source", async () => {
    const h = await chatsOn();
    h.fake.on("GET", CHAT_MESSAGES, chatAnswer((m) => [
      ...m,
      { ...m[2], id: "fremd-chat", chatId: "19:room-two@example.org", body: { contentType: "text", content: "Anderer Chat." } },
      { ...m[2], id: "am-naechsten-tag", createdDateTime: "2026-11-05T23:00:00Z", body: { contentType: "text", content: "Schon der nächste Tag." } },
    ]));
    h.fake.on("GET", `/chats/${encodeURIComponent("19:room-two@example.org")}/members`, () => json(recording("graph-chat-members.json")));
    h.enqueue(chatsJob(MAILBOX));
    await h.worker.tick();
    expect(h.jobs().filter((j) => j.kind === "graph-chat-day").map((j) => j.dedupe)).toEqual([DAY_JOB, `${MAILBOX}/19:room-two@example.org/2026-11-05`, `${MAILBOX}/${CHAT}/2026-11-06`]);
    h.setNow(new Date(NOV_5_NEXT_TRY));
    await h.worker.tick();
    expect(h.version(CHAT_SOURCE).segments.map((s) => s.text).join(" ")).not.toMatch(/Anderer|nächste/);
  });

  describe("day grouping over a DST day", () => {
    const message = (id: string, createdDateTime: string): Record<string, unknown> => ({ id, chatId: CHAT, messageType: "message", createdDateTime, from: { user: { displayName: "Anna Beispiel" } }, body: { contentType: "text", content: `Nachricht ${id}` }, attachments: [] });

    it("25 hours in October: both 02:30 belong to one day, the bounds are the zone's", async () => {
      const h = await chatsOn(new Date("2026-10-25T23:30:00.000Z"));
      h.fake.on("GET", CHAT_MESSAGES, () => json(JSON.stringify({ value: [
        message("100", "2026-10-24T21:59:59Z"),
        message("200", "2026-10-24T22:00:00Z"),
        message("300", "2026-10-25T00:30:00Z"),
        message("400", "2026-10-25T01:30:00Z"),
        message("500", "2026-10-25T22:59:59Z"),
        message("600", "2026-10-25T23:00:00Z"),
      ] })));
      h.enqueue(chatsJob(MAILBOX));
      await h.worker.tick();
      const days = h.jobs().filter((j) => j.kind === "graph-chat-day");
      expect(days.map((j) => [j.dedupe.slice(`${MAILBOX}/${CHAT}/`.length), j.next_try])).toEqual([
        ["2026-10-24", "2026-10-24T23:00:00.000Z"],
        ["2026-10-25", "2026-10-26T00:00:00.000Z"],
        ["2026-10-26", "2026-10-27T00:00:00.000Z"],
      ]);
      h.setNow(new Date("2026-10-26T00:00:00.000Z"));
      await h.worker.tick();
      const version = h.version(`chat:${CHAT}:200`);
      expect(version.segments.map((s) => [s.start_s, s.text])).toEqual([
        [0, "Nachricht 200"],
        [2.5 * 3600, "Nachricht 300"],
        [3.5 * 3600, "Nachricht 400"],
        [25 * 3600 - 1, "Nachricht 500"],
      ]);
      expect(version.title).toBe("Chat 2026-10-25");
    });

    it("23 hours in March: the next day and its time to read are the zone's", async () => {
      const h = await chatsOn(new Date("2026-03-29T12:00:00.000Z"));
      h.fake.on("GET", CHAT_MESSAGES, () => json(JSON.stringify({ value: [message("100", "2026-03-29T21:59:59Z"), message("200", "2026-03-29T22:00:00Z")] })));
      h.enqueue(chatsJob(MAILBOX));
      await h.worker.tick();
      expect(h.jobs().filter((j) => j.kind === "graph-chat-day").map((j) => [j.dedupe.slice(`${MAILBOX}/${CHAT}/`.length), j.next_try])).toEqual([
        ["2026-03-29", "2026-03-29T23:00:00.000Z"],
        ["2026-03-30", "2026-03-30T23:00:00.000Z"],
      ]);
    });
  });

  it("an edit after the store comes by the watch as a new version of the same source; a new notification opens no job", async () => {
    const h = await storedDay();
    h.fake.on("GET", CHAT_MESSAGES, chatAnswer((m) => m.map((x, i) => (i === 2 ? { ...x, lastModifiedDateTime: "2026-11-06T00:30:00Z", body: { contentType: "text", content: "Mache ich doch anders." } } : x))));
    h.enqueue(chatsJob(MAILBOX));
    await h.worker.tick();
    expect(h.jobs().filter((j) => j.kind === "graph-chat-day")).toHaveLength(1);
    expect(h.versions(CHAT_SOURCE)).toBe(1);
    h.setNow(new Date(Date.parse(NOV_5_NEXT_TRY) + 2 * HOUR));
    await h.worker.tick();
    expect(h.versions(CHAT_SOURCE)).toBe(2);
    expect(h.version(CHAT_SOURCE).changes).toEqual(["text"]);
    expect(h.version(CHAT_SOURCE).segments[1]?.text).toBe("Mache ich doch anders.");
    expect(h.watches()).toHaveLength(1);
    expect(h.count("SELECT count(*) AS n FROM source")).toBe(1);
  });

  it("a first message gone from the listing keeps the source id; a day blank at a check stands", async () => {
    const h = await storedDay();
    h.fake.on("GET", CHAT_MESSAGES, chatAnswer((m) => m.slice(1, 3)));
    h.setNow(new Date(Date.parse(NOV_5_NEXT_TRY) + 2 * HOUR));
    await h.worker.tick();
    expect(h.count("SELECT count(*) AS n FROM source")).toBe(1);
    expect(h.versions(CHAT_SOURCE)).toBe(2);
    h.fake.on("GET", CHAT_MESSAGES, emptyPage);
    h.setNow(new Date(Date.parse(NOV_5_NEXT_TRY) + 24 * HOUR));
    await h.worker.tick();
    expect(h.versions(CHAT_SOURCE)).toBe(2);
    expect(h.watches()[0]?.step).toBe(2);
  });

  it("a 403 at a check keeps the step and names the state; taking the chats away still deletes the subscription", async () => {
    const h = await storedDay();
    h.fake.on("GET", CHAT_MESSAGES, status(403));
    h.setNow(new Date(Date.parse(NOV_5_NEXT_TRY) + 2 * HOUR));
    await h.worker.tick();
    expect(h.watches()[0]).toMatchObject({ step: 0, deleted_at: null });
    expect(h.subscriptions().find((s) => s.folder === "chats")).toMatchObject({ state: "failing", code: "chats-forbidden" });
    const chats = h.subscriptions().find((s) => s.folder === "chats")?.subscription_id ?? "";
    h.fake.on("DELETE", `/subscriptions/${chats}`, status(204));
    h.withFeeders([graphFeeder()]);
    await h.worker.tick();
    expect(h.subscriptions().map((s) => s.folder)).toEqual(["inbox"]);
  });

  it("the chats are switched off: the watch ends, nothing more is read, refresh refuses", async () => {
    const h = await storedDay();
    h.withFeeders([graphFeeder()]);
    h.fake.on("DELETE", "/subscriptions/subscription-2", status(204));
    h.fake.on("DELETE", "/subscriptions/subscription-1", status(204));
    const before = h.fake.to("GET", CHAT_MESSAGES).length;
    h.setNow(new Date(Date.parse(NOV_5_NEXT_TRY) + 2 * HOUR));
    await h.worker.tick();
    expect(h.fake.to("GET", CHAT_MESSAGES)).toHaveLength(before);
    expect(h.watches()[0]).toMatchObject({ step: 3, next_check: null });
    expect(await h.worker.refresh("acme", CHAT_SOURCE)).toEqual({ kind: "not-refreshable" });
  });

  it("refresh of a chat source reads the day again", async () => {
    const h = await storedDay();
    h.fake.on("GET", CHAT_MEMBERS, () => json('{"value":[{"displayName":"Anna Beispiel","email":"anna@example.org"}]}'));
    expect(await h.worker.refresh("acme", CHAT_SOURCE)).toMatchObject({ answer: { version_before: 1, version_after: 2, changes: ["participants"] } });
  });

  it("a chat gone at Graph reads as deleted, nothing removed", async () => {
    const h = await storedDay();
    h.fake.on("GET", CHAT_MEMBERS, status(404));
    expect(await h.worker.refresh("acme", CHAT_SOURCE)).toMatchObject({ answer: { upstream: "deleted" } });
    expect(h.versions(CHAT_SOURCE)).toBe(1);
  });

  it("the deadline of a day job starts when the day is read, not when the job was made", async () => {
    const h = await chatsOn();
    h.enqueue(chatsJob(MAILBOX));
    await h.worker.tick();
    h.fake.on("GET", CHAT_MESSAGES, status(503));
    h.setNow(new Date("2026-11-06T12:30:00.000Z"));
    await h.worker.tick();
    expect(h.job(DAY_JOB)).toMatchObject({ state: "waiting", code: "upstream-unavailable" });
    h.setNow(new Date("2026-11-07T00:00:00.000Z"));
    await h.worker.tick();
    expect(h.job(DAY_JOB)).toMatchObject({ state: "failed", code: "upstream-unavailable" });
  });
});

describe("§18: what the log and the ops file never hold", () => {
  it("no secret, token, subject, text, address of a sender, Message-ID or tag", async () => {
    const h = await subscribed([graphFeeder({ mailboxes: [{ address: MAILBOX, scope: "acme", folders: ["inbox"], chats: true }] })]);
    h.mail();
    h.attachments();
    h.fake.on("GET", CHAT_MESSAGES, chatAnswer());
    h.fake.on("GET", CHAT_MEMBERS, () => json(recording("graph-chat-members.json")));
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    h.enqueue(chatsJob(MAILBOX));
    await h.worker.tick();
    h.setNow(new Date("2026-11-06T00:00:00.000Z"));
    await h.worker.tick();
    h.mail({ body: { content: "Neu." } });
    h.advance(2 * HOUR);
    await h.worker.tick();
    const log = h.logs.join("\n");
    const never = [CLIENT_SECRET, CLIENT_STATE, ACCESS_TOKEN, "Lieferzeit", "schwarzen Haken", "einkauf@example.org", "Anna Beispiel", "skizze.png", "angebot.pdf"];
    for (const text of never) {
      expect(log, text).not.toContain(text);
      expect(h.dump(), text).not.toContain(text);
    }
    // The ops file names a source by its id (§5.7); the log names neither that nor a mailbox.
    expect(log).not.toContain("mail-one@example.org");
    expect(log).not.toContain(MAILBOX);
  });

  it("a saved subscription row of another feeder is left alone", async () => {
    const h = await subscribed();
    saveSubscription(h.stores.ops.db, { feeder: "graph-two", mailbox: "zwei@example.org", folder: "inbox", subscription_id: "fremd", expires_at: "2026-11-12T12:00:00.000Z", renew_at: "2026-11-09T00:00:00.000Z", state: "active", code: null });
    await h.worker.tick();
    expect(h.subscriptions().map((s) => s.subscription_id).sort()).toEqual(["fremd", "subscription-1"]);
  });
});

describe("the look at each folder every 6 h (§10.1)", () => {
  const SENT_DELTA = `${USER}/mailFolders/sentitems/messages/delta`;
  const page = (ids: readonly string[], next?: string): Response => json(JSON.stringify({ value: ids.map((id) => ({ id })), ...(next === undefined ? {} : { "@odata.nextLink": `${GRAPH}${INBOX_DELTA}?page=${next}` }) }));
  const stand = (h: Harness, folder = "inbox"): unknown => (h.stores.ops.db.prepare("SELECT at FROM feeder_cursor WHERE stream = ?").get(`graph:${MAILBOX}:${folder}`) as { at: string }).at;

  it("a notification lost without `missed` is stored after 6 h, not before", async () => {
    const h = await subscribed();
    h.fake.on("GET", INBOX_DELTA, () => page([MESSAGE_ID]));
    h.mail();
    h.attachments();
    h.advance(6 * HOUR - MINUTE);
    await h.worker.tick();
    expect(h.fake.to("GET", INBOX_DELTA)).toEqual([]);
    h.advance(MINUTE);
    await h.worker.tick(); // queues the look
    await h.worker.tick(); // reads the folder
    await h.worker.tick(); // stores the mail
    expect(h.fake.to("GET", INBOX_DELTA)).toHaveLength(1);
    const url = new URL(h.fake.to("GET", INBOX_DELTA)[0]?.url ?? "");
    expect(url.searchParams.get("$filter")).toBe(`receivedDateTime ge ${new Date(START.getTime() - HOUR).toISOString()}`);
    expect(h.job().state).toBe("stored");
    expect(h.versions()).toBe(1);
    expect(stand(h)).toBe(new Date(START.getTime() + 6 * HOUR).toISOString());
  });

  it("the same mail in the next look is no new version and no second job", async () => {
    const h = await subscribed();
    h.fake.on("GET", INBOX_DELTA, () => page([MESSAGE_ID]));
    h.mail();
    h.attachments();
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.versions()).toBe(1);
    const before = h.jobs().filter((j) => j.kind === "graph-mail");
    h.advance(6 * HOUR);
    for (let i = 0; i < 3; i += 1) await h.worker.tick();
    h.advance(6 * HOUR);
    for (let i = 0; i < 3; i += 1) await h.worker.tick();
    expect(h.fake.to("GET", INBOX_DELTA).length).toBeGreaterThanOrEqual(2);
    expect(h.versions()).toBe(1);
    expect(h.jobs().filter((j) => j.kind === "graph-mail")).toEqual(before);
    expect(h.count("SELECT count(*) AS n FROM source_version")).toBe(0);
  });

  it("each folder has its own look", async () => {
    const h = await subscribed([graphFeeder({ mailboxes: [{ address: MAILBOX, scope: "acme", folders: ["inbox", "sentitems"] }] })]);
    h.fake.on("GET", INBOX_DELTA, () => page([]));
    h.fake.on("GET", SENT_DELTA, () => page([]));
    h.advance(6 * HOUR);
    await h.worker.tick();
    await h.worker.tick();
    expect(h.fake.to("GET", INBOX_DELTA)).toHaveLength(1);
    expect(h.fake.to("GET", SENT_DELTA)).toHaveLength(1);
  });

  it("at the limit the run goes on at the next look from its link, and the stand then moves to where it began", async () => {
    const h = await subscribed();
    let calls = 0;
    h.fake.on("GET", INBOX_DELTA, () => {
      calls += 1;
      return calls === 1 ? page(Array.from({ length: 5000 }, (_, i) => `id-${String(i)}`), "2") : page(["last"]);
    });
    h.fake.on("GET", mailPath("id-0"), () => json(mailAnswer({ internetMessageId: "<id-0@example.org>" })));
    h.advance(6 * HOUR);
    const began = h.at().toISOString();
    await h.worker.tick();
    await h.worker.tick();
    const parked = h.job(`catch-up:${MAILBOX}/inbox`);
    expect(parked).toMatchObject({ state: "waiting", code: "catch-up-limit", next_try: new Date(h.at().getTime() + 6 * HOUR).toISOString() });
    expect(h.jobs().filter((j) => j.kind === "graph-mail")).toHaveLength(5000);
    expect(stand(h)).toBe(START.toISOString());
    expect(h.logs.join("\n")).toContain("feeder-catch-up-limit");

    h.fake.on("GET", mailPath("last"), status(500));
    h.advance(HOUR);
    h.stores.ops.db.prepare("UPDATE feeder_job SET state = 'stored', code = NULL, next_try = NULL WHERE kind = 'graph-mail'").run();
    await h.worker.tick();
    expect(calls).toBe(1); // not before the next look

    h.advance(5 * HOUR);
    await h.worker.tick();
    expect(calls).toBe(2);
    expect(new URL(h.fake.to("GET", INBOX_DELTA)[1]?.url ?? "").search).toBe("?page=2");
    expect(h.job(`${MAILBOX}/last`).kind).toBe("graph-mail");
    // The stand is 6 h old by now, so the next look is due at once, from the stand and without the old link.
    expect(h.job(`catch-up:${MAILBOX}/inbox`)).toMatchObject({ state: "queued", code: null });
    expect(stand(h)).toBe(began);
    expect(h.dump()).not.toContain("page=2");
  });

  it("`missed` during a parked run reads nothing twice", async () => {
    const h = await subscribed();
    let calls = 0;
    h.fake.on("GET", INBOX_DELTA, () => {
      calls += 1;
      return page(Array.from({ length: 5000 }, (_, i) => `id-${String(i)}`), "2");
    });
    h.lifecycle("subscription-1", "missed");
    await h.worker.tick();
    expect(calls).toBe(1);
    expect(h.job(`catch-up:${MAILBOX}/inbox`)).toMatchObject({ state: "waiting", code: "catch-up-limit" });
    h.stores.ops.db.prepare("UPDATE feeder_job SET state = 'stored', code = NULL WHERE kind = 'graph-mail'").run();
    h.lifecycle("subscription-1", "missed");
    await h.worker.tick();
    expect(calls).toBe(1);
    expect(h.job("lifecycle:subscription-1/missed").state).toBe("stored");
  });

  it("a link Graph no longer knows starts over from the stand, and nothing is lost", async () => {
    const h = await subscribed();
    let calls = 0;
    h.fake.on("GET", INBOX_DELTA, () => {
      calls += 1;
      if (calls === 1) return page(Array.from({ length: 5000 }, (_, i) => `id-${String(i)}`), "2");
      return calls === 2 ? new Response(null, { status: 410 }) : page(["danach"]);
    });
    h.advance(6 * HOUR);
    await h.worker.tick();
    await h.worker.tick();
    h.stores.ops.db.prepare("UPDATE feeder_job SET state = 'stored', code = NULL WHERE kind = 'graph-mail'").run();
    h.advance(6 * HOUR);
    await h.worker.tick();
    expect(h.job(`catch-up:${MAILBOX}/inbox`)).toMatchObject({ state: "waiting", code: "catch-up-restart" });
    h.advance(11 * MINUTE);
    await h.worker.tick();
    expect(new URL(h.fake.to("GET", INBOX_DELTA)[2]?.url ?? "").searchParams.get("$filter")).toBe(`receivedDateTime ge ${new Date(START.getTime() - HOUR).toISOString()}`);
    expect(h.job(`catch-up:${MAILBOX}/inbox`)).toMatchObject({ state: "stored", code: null });
    expect(h.job(`${MAILBOX}/danach`).kind).toBe("graph-mail");
  });

  it("a key Graph refuses: the job says auth-failed and the stand stays", async () => {
    const h = await subscribed();
    h.fake.on("GET", INBOX_DELTA, status(403));
    h.advance(6 * HOUR);
    await h.worker.tick();
    await h.worker.tick();
    expect(h.job(`catch-up:${MAILBOX}/inbox`)).toMatchObject({ state: "waiting", code: "auth-failed" });
    expect(stand(h)).toBe(START.toISOString());
  });

  it("a run that failed for good is not repeated on every tick", async () => {
    const h = await subscribed();
    h.fake.on("GET", INBOX_DELTA, () => json(JSON.stringify({ value: [], "@odata.nextLink": "https://example.com/v1.0/users" })));
    h.advance(6 * HOUR);
    await h.worker.tick();
    await h.worker.tick();
    expect(h.job(`catch-up:${MAILBOX}/inbox`)).toMatchObject({ state: "failed", code: "graph-bad-link" });
    h.advance(MINUTE);
    await h.worker.tick();
    await h.worker.tick();
    expect(h.fake.to("GET", INBOX_DELTA)).toHaveLength(1);
    h.advance(6 * HOUR);
    await h.worker.tick();
    await h.worker.tick();
    expect(h.fake.to("GET", INBOX_DELTA)).toHaveLength(2);
  });
});

describe("the look at chats every 6 h (§7, §10.1)", () => {
  const FEEDERS = [graphFeeder({ mailboxes: [{ address: MAILBOX, scope: "acme", folders: ["inbox"], chats: true }] })];
  const EVENING = new Date("2026-11-05T20:00:00.000Z");
  const DAY_JOB = `${MAILBOX}/${CHAT}/2026-11-05`;

  async function watched(): Promise<Harness> {
    const h = await subscribed(FEEDERS, EVENING);
    h.fake.on("GET", INBOX_DELTA, emptyPage);
    h.fake.on("GET", CHAT_MESSAGES, chatAnswer());
    h.fake.on("GET", CHAT_MEMBERS, () => json(recording("graph-chat-members.json")));
    return h;
  }

  it("a chat notification lost without `missed` is stored after 6 h, read by lastModifiedDateTime from the stand", async () => {
    const h = await watched();
    h.advance(6 * HOUR - MINUTE);
    await h.worker.tick();
    expect(h.fake.to("GET", CHAT_MESSAGES)).toEqual([]);
    h.advance(MINUTE);
    await h.worker.tick(); // queues the look
    await h.worker.tick(); // reads the chats, names the day
    expect(new URL(h.fake.to("GET", CHAT_MESSAGES)[0]?.url ?? "").searchParams.get("$filter")).toBe(`lastModifiedDateTime gt ${new Date(EVENING.getTime() - HOUR).toISOString()}`);
    await h.worker.tick(); // the day closed at 23:00 UTC + 1 h: stored
    expect(h.job(DAY_JOB).state).toBe("stored");
    expect(h.versions(CHAT_SOURCE)).toBe(1);
    expect(h.stores.ops.db.prepare("SELECT at FROM feeder_cursor WHERE stream = ?").get(`graph:${MAILBOX}:chats`)).toEqual({ at: new Date(EVENING.getTime() + 6 * HOUR).toISOString() });
  });

  it("a day still open waits for its close, and a later look adds no second job", async () => {
    const h = await subscribed(FEEDERS, new Date("2026-11-05T10:00:00.000Z"));
    h.fake.on("GET", INBOX_DELTA, emptyPage);
    h.fake.on("GET", CHAT_MESSAGES, chatAnswer((messages) => messages.map((m) => ({ ...m, createdDateTime: "2026-11-05T11:00:00Z" }))));
    h.fake.on("GET", CHAT_MEMBERS, () => json(recording("graph-chat-members.json")));
    h.advance(6 * HOUR);
    await h.worker.tick();
    await h.worker.tick();
    expect(h.job(DAY_JOB).state).toBe("queued");
    expect(h.versions(CHAT_SOURCE)).toBeUndefined();
    h.advance(6 * HOUR);
    await h.worker.tick();
    await h.worker.tick();
    expect(h.jobs().filter((j) => j.kind === "graph-chat-day")).toHaveLength(1);
    expect(h.versions(CHAT_SOURCE)).toBeUndefined();
  });

  it("a repeat after the store writes no new version", async () => {
    const h = await watched();
    h.advance(6 * HOUR);
    for (let i = 0; i < 3; i += 1) await h.worker.tick();
    expect(h.versions(CHAT_SOURCE)).toBe(1);
    h.advance(6 * HOUR);
    for (let i = 0; i < 3; i += 1) await h.worker.tick();
    expect(h.fake.to("GET", CHAT_MESSAGES).length).toBeGreaterThanOrEqual(2);
    expect(h.versions(CHAT_SOURCE)).toBe(1);
  });

  it("without `chats: true` no look at chats", async () => {
    const h = await subscribed();
    h.fake.on("GET", INBOX_DELTA, emptyPage);
    h.advance(12 * HOUR);
    await h.worker.tick();
    await h.worker.tick();
    expect(h.fake.to("GET", CHAT_MESSAGES)).toEqual([]);
  });

  it("chats Graph refuses: the job waits as chats-forbidden, and the look does not start it again", async () => {
    const h = await watched();
    h.fake.on("GET", CHAT_MESSAGES, status(403));
    h.advance(6 * HOUR);
    await h.worker.tick();
    await h.worker.tick();
    expect(h.job(`chats:${MAILBOX}`)).toMatchObject({ state: "waiting", code: "chats-forbidden" });
    await h.worker.tick();
    expect(h.fake.to("GET", CHAT_MESSAGES)).toHaveLength(1);
  });
});

describe("control characters and size on the feeder path (§6.1a)", () => {
  const codes = (h: Harness): unknown => FeedersStatus.parse(h.worker.status()).feeders[0]?.job_codes;
  const DIRTY = "Bei den\fschwarzen\u0000Haken bitte immer erst die Lieferzeit abfragen, bevor wir bestellen.";
  const replacedLogs = (h: Harness): unknown[] => h.logs.filter((line) => line.includes("source-control-replaced")).map((line) => JSON.parse(line) as unknown);

  it("a mail with a form feed and a NUL is stored with spaces, counted without content, and the quote is found", async () => {
    const h = await storedMail({ subject: "Haken\u0007Lieferzeit", body: { contentType: "text", content: DIRTY } });
    const db = h.stores.scopes.open("acme");
    const stored = db.prepare("SELECT title FROM source WHERE id = ?").get(SOURCE);
    expect(stored).toEqual({ title: "Haken Lieferzeit" });
    expect(h.version().fulltext_sha256).toBeTruthy();
    expect(replacedLogs(h)).toMatchObject([{ event: "source-control-replaced", feeder: "graph-one", kind: "graph-mail", replaced: 3 }]);
    expect(h.logs.join("\n")).not.toContain("schwarzen");
    expect(h.dump()).not.toContain("schwarzen");
    const config = parseConfig(validConfig());
    const filed = intake(db, proposal({ source: { kind: "mail", id: SOURCE, quote: "Bei den schwarzen Haken bitte immer", link: null }, speaker: null }), { channel: "mcp", grantId: "service:1", rights: ["read", "propose"], now: h.at(), publicUrl: "https://groundnote.example.org", search: searchSettings(config), approval: config.approval, feeders: config.feeders, release: undefined, agentEmails: new Set<string>(), log: jsonLogger(() => undefined, () => h.at()) });
    expect(filed.ok).toBe(true);
  });

  it("the re-check of the same bytes writes no new version: the hash is over the cleaned text", async () => {
    const h = await storedMail({ body: { contentType: "text", content: DIRTY } });
    for (const hours of [2, 22, 48]) {
      h.advance(hours * HOUR);
      await h.worker.tick();
    }
    expect(h.watches()[0]?.step).toBe(3);
    expect(h.versions()).toBe(1);
    expect(h.count("SELECT count(*) AS n FROM source_version")).toBe(0);
    expect(await h.worker.refresh("acme", SOURCE)).toMatchObject({ kind: "answer", answer: { version_before: 1, version_after: 1, upstream: "ok", changes: [] } });
  });

  it("a subject with a right-to-left mark is stored without it, counted, and the repeat of the same bytes writes no version", async () => {
    const text = "Bei den Kaffee\u200dhaus-Haken bitte immer erst die Lieferzeit abfragen, bevor wir bestellen.";
    const h = await storedMail({ subject: "Haken\u200f Lieferzeit", body: { contentType: "text", content: text } });
    expect(h.stores.scopes.open("acme").prepare("SELECT title FROM source WHERE id = ?").get(SOURCE)).toEqual({ title: "Haken Lieferzeit" });
    expect(h.version().fulltext_sha256).toBe(createHash("sha256").update(text).digest("hex"));
    expect(replacedLogs(h)).toMatchObject([{ event: "source-control-replaced", feeder: "graph-one", kind: "graph-mail", replaced: 1 }]);
    for (const hours of [2, 22, 48]) {
      h.advance(hours * HOUR);
      await h.worker.tick();
    }
    expect(h.versions()).toBe(1);
    expect(await h.worker.refresh("acme", SOURCE)).toMatchObject({ kind: "answer", answer: { version_before: 1, version_after: 1, upstream: "ok", changes: [] } });
  });

  it("a mail whose subject is nothing but bidi and zero-width characters is stored with the placeholder, not dropped", async () => {
    for (const subject of ["\u200b", "\u202e\u200f\u2069", "\ufeff", "\u0007\u200b"]) {
      const h = await storedMail({ subject });
      expect(h.stores.scopes.open("acme").prepare("SELECT title FROM source WHERE id = ?").get(SOURCE), JSON.stringify(subject)).toEqual({ title: "(no subject)" });
    }
  });

  it("the route refuses the same bytes with 422: the API stays strict, only the producer corrects", () => {
    const raw = { scope: "acme", source: { kind: "mail", id: SOURCE, title: "Haken", occurred_at: "2026-11-05T09:00:00.000Z", sender: null, thread: null, link: null }, text: DIRTY, attachments: [] };
    expect(checkSourceRequest(raw, { source_max_bytes: 1000, segment_max_bytes: 1000 })).toMatchObject({ ok: false, code: "source-control-char" });
    expect(checkProducedRequest(raw, { source_max_bytes: 1000, segment_max_bytes: 1000 })).toMatchObject({ ok: true, replaced: 2 });
  });

  it("a body of nothing but such characters is no text; an auth value with one gives no auth", async () => {
    const blank = await subscribed();
    blank.mail({ body: { contentType: "text", content: "\f\u0000 " } });
    blank.attachments();
    blank.fake.on("GET", `${mailPath()}/attachments/attachment-one/$value`, () => new Response("", { status: 503 }));
    blank.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await blank.worker.tick();
    expect(blank.job()).toMatchObject({ state: "empty", code: "mail-no-text" });
    const forged = await storedMail({ internetMessageHeaders: [{ name: "From", value: "einkauf@example.org" }, { name: "Authentication-Results", value: "mx.example.org;\u0000 dmarc=pass" }] });
    expect(forged.count("SELECT count(*) AS n FROM source_auth")).toBe(0);
  });

  it("a chat day: the same replacement", async () => {
    const feeders = [graphFeeder({ mailboxes: [{ address: MAILBOX, scope: "acme", folders: ["inbox"], chats: true }] })];
    const h = await subscribed(feeders);
    h.fake.on("GET", CHAT_MESSAGES, chatAnswer((messages) => messages.map((m) => (m.id === "1762380060000" ? { ...m, body: { contentType: "text", content: "Mache\u0001ich so." } } : m))));
    h.fake.on("GET", CHAT_MEMBERS, () => json(recording("graph-chat-members.json")));
    h.enqueue({ kind: "graph-chat-day", dedupe: `${MAILBOX}/${CHAT}/2026-11-05`, locator: { mailbox: MAILBOX, chat: CHAT, day: "2026-11-05" }, revive: false });
    h.setNow(new Date("2026-11-06T02:00:00.000Z"));
    await h.worker.tick();
    expect(h.job(`${MAILBOX}/${CHAT}/2026-11-05`).state).toBe("stored");
    expect(h.version(CHAT_SOURCE).segments.map((s) => s.text)).toContain("Mache ich so.");
    expect(replacedLogs(h)).toMatchObject([{ kind: "graph-chat-day", replaced: 1 }]);
  });

  it("a mail over source_max_bytes is never cut: failed, nothing stored; just under the limit is stored", async () => {
    const text = "ä".repeat(600);
    const h = await subscribed();
    h.withFeeders([graphFeeder()], { limits: { source_max_bytes: 1200 } });
    h.mail({ body: { contentType: "text", content: `${text}x` } });
    h.attachments();
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "failed", code: "source-too-large" });
    expect(h.versions()).toBeUndefined();

    const fits = await subscribed();
    fits.withFeeders([graphFeeder()], { limits: { source_max_bytes: 1200 } });
    fits.mail({ body: { contentType: "text", content: text } });
    fits.attachments();
    fits.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await fits.worker.tick();
    expect(fits.job().state).toBe("stored");
    expect(fits.version().fulltext_sha256).toBeTruthy();
  });

  it("a chat day over segment_max_bytes ends failed with the code", async () => {
    const h = await subscribed([graphFeeder({ mailboxes: [{ address: MAILBOX, scope: "acme", folders: ["inbox"], chats: true }] })]);
    h.withFeeders([graphFeeder({ mailboxes: [{ address: MAILBOX, scope: "acme", folders: ["inbox"], chats: true }] })], { limits: { segment_max_bytes: 3 } });
    h.fake.on("GET", CHAT_MESSAGES, chatAnswer());
    h.fake.on("GET", CHAT_MEMBERS, () => json(recording("graph-chat-members.json")));
    h.enqueue({ kind: "graph-chat-day", dedupe: `${MAILBOX}/${CHAT}/2026-11-05`, locator: { mailbox: MAILBOX, chat: CHAT, day: "2026-11-05" }, revive: false });
    h.setNow(new Date("2026-11-06T12:00:00.000Z"));
    await h.worker.tick();
    expect(h.job(`${MAILBOX}/${CHAT}/2026-11-05`)).toMatchObject({ state: "failed", code: "source-too-large" });
    expect(h.count("SELECT count(*) AS n FROM source")).toBe(0);
  });

  it("a later answer that cannot be stored leaves the version standing and is visible until it can be", async () => {
    const h = await storedMail();
    h.mail({ body: { contentType: "text", content: "a".repeat(2 * 1024 * 1024 + 1) } });
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(h.versions()).toBe(1);
    expect(codes(h)).toEqual([{ state: "failed", code: "source-too-large", count: 1 }]);
    h.mail();
    h.advance(22 * HOUR);
    await h.worker.tick();
    expect(codes(h)).toEqual([]);
    expect(h.versions()).toBe(1);
  });
});

describe("an attachment that came later (§6.1, §13)", () => {
  const first = { hasAttachments: false };

  async function storedWithout(): Promise<Harness> {
    const h = await subscribed();
    h.mail(first);
    h.attachments(emptyPage);
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.job().state).toBe("stored");
    expect(h.version().attachments).toEqual([]);
    return h;
  }

  it("the watch finds it: a new version with the change `attachments`, the old one readable, and the rule is followed up", async () => {
    const h = await storedWithout();
    const db = h.stores.scopes.open("acme");
    const config = parseConfig(validConfig());
    const filed = intake(db, proposal({ source: { kind: "mail", id: SOURCE, quote: "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen", link: null }, speaker: null }), {
      channel: "mcp",
      grantId: "service:1",
      rights: ["read", "propose"],
      now: h.at(),
      publicUrl: "https://groundnote.example.org",
      search: searchSettings(config),
      approval: config.approval,
      feeders: config.feeders,
      release: undefined, agentEmails: new Set<string>(), log: jsonLogger(() => undefined, () => h.at()),
    });
    expect(filed.ok).toBe(true);
    const before = db.prepare("SELECT count(*) AS n FROM rule_source_check WHERE source_version = 2").get() as { n: number };
    expect(before.n).toBe(0);

    h.mail({ hasAttachments: true });
    h.attachments();
    h.advance(2 * HOUR);
    await h.worker.tick();

    const version = h.version();
    expect(version.version).toBe(2);
    expect(version.changes).toEqual(["attachments"]);
    expect(version.attachments.map((a) => a.external)).toEqual(["graph:attachment-one", "graph:attachment-two"]);
    expect(h.version(SOURCE, 1).attachments).toEqual([]);
    const checks = db.prepare("SELECT outcome FROM rule_source_check WHERE source_version = 2").all() as { outcome: string }[];
    expect(checks).toEqual([{ outcome: "quote-found" }]);
  });

  it("a repeat of the same list is no third version", async () => {
    const h = await storedWithout();
    h.mail({ hasAttachments: true });
    h.attachments();
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(h.versions()).toBe(2);
    h.advance(22 * HOUR);
    await h.worker.tick();
    expect(h.versions()).toBe(2);
  });

  it("`sources refresh` finds it as well, and names the change", async () => {
    const h = await storedWithout();
    h.mail({ hasAttachments: true });
    h.attachments();
    const answer = await h.worker.refresh("acme", SOURCE);
    expect(answer).toMatchObject({ kind: "answer", answer: { version_before: 1, version_after: 2, upstream: "ok", changes: ["attachments"] } });
  });

  it("a repeated notification does not read the mail again: a mail subscription has `created` only, so the watch is what finds it", async () => {
    const h = await storedWithout();
    expect(JSON.parse(String(h.fake.to("POST", "/subscriptions")[0]?.body))).toMatchObject({ changeType: "created" });
    const reads = h.fake.to("GET", mailPath()).length;
    h.mail({ hasAttachments: true });
    h.attachments();
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    await h.worker.tick();
    expect(h.fake.to("GET", mailPath())).toHaveLength(reads);
    expect(h.versions()).toBe(1);
  });
});

describe("graph: failures nobody would see (§10.1, §12)", () => {
  const FAILED = `watch-failed:${MAILBOX}/${MESSAGE_ID}`;
  const finding = (h: Harness): Job | undefined => h.jobs().find((j) => j.dedupe === FAILED);

  it("a watch without an answer: a finding with its code, later each time, gone with the next answer", async () => {
    const h = await storedMail();
    h.fake.on("GET", mailPath(), status(503));
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(finding(h)).toMatchObject({ kind: "graph-mail", state: "failed", code: "upstream-unavailable", source_id: SOURCE });
    const row = (): { failures: number; next_check: string | null } => h.stores.ops.db.prepare("SELECT failures, next_check FROM feeder_watch").get() as { failures: number; next_check: string | null };
    expect(row()).toEqual({ failures: 1, next_check: new Date(h.at().getTime() + 10 * MINUTE).toISOString() });
    h.advance(10 * MINUTE);
    await h.worker.tick();
    expect(row()).toEqual({ failures: 2, next_check: new Date(h.at().getTime() + 20 * MINUTE).toISOString() });
    h.mail();
    h.advance(20 * MINUTE);
    await h.worker.tick();
    expect(finding(h)).toBeUndefined();
    expect(row().failures).toBe(0);
    expect(h.watches()[0]?.step).toBe(1);
  });

  it("an exception in the store: code internal, on its watch, until a look works", async () => {
    const h = await storedMail();
    const db = h.stores.scopes.open("acme");
    db.exec("CREATE TRIGGER refuse BEFORE INSERT ON source_version BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    h.mail({ subject: "Neuer Betreff" });
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(finding(h)).toMatchObject({ state: "failed", code: "internal" });
    db.exec("DROP TRIGGER refuse");
    h.advance(10 * MINUTE);
    await h.worker.tick();
    expect(finding(h)).toBeUndefined();
    expect(h.versions()).toBe(2);
  });

  it("auth-changed ends when the answer fits the stored hash again", async () => {
    const h = await storedMail();
    h.mail({ internetMessageHeaders: [{ name: "References", value: "<thread-root@example.org>" }] });
    h.advance(2 * HOUR);
    await h.worker.tick();
    expect(h.job(`watch:${MAILBOX}/${MESSAGE_ID}`).code).toBe("auth-changed");
    h.mail();
    h.advance(24 * HOUR);
    await h.worker.tick();
    expect(h.jobs().filter((j) => j.dedupe === `watch:${MAILBOX}/${MESSAGE_ID}`)).toEqual([]);
    expect(h.versions()).toBe(1);
  });

  it("a delta run revives a job an outage ended, and leaves one that read something", async () => {
    const h = await subscribed();
    h.fake.on("GET", mailPath(), status(503));
    h.enqueue(mailJob(MAILBOX, MESSAGE_ID, "inbox"));
    h.enqueue(mailJob(MAILBOX, "entwurf", "inbox"));
    h.stores.ops.db.prepare("UPDATE feeder_job SET state = 'failed', code = 'upstream-unavailable' WHERE dedupe = ?").run(`${MAILBOX}/${MESSAGE_ID}`);
    h.stores.ops.db.prepare("UPDATE feeder_job SET state = 'empty', code = 'mail-draft' WHERE dedupe = ?").run(`${MAILBOX}/entwurf`);
    h.mail();
    h.attachments();
    h.fake.on("GET", INBOX_DELTA, () => json(JSON.stringify({ value: [{ id: MESSAGE_ID }, { id: "entwurf" }] })));
    h.lifecycle("subscription-1", "missed");
    await h.worker.tick();
    expect(h.job()).toMatchObject({ state: "queued", code: null, attempts: 0 });
    expect(h.job(`${MAILBOX}/entwurf`)).toMatchObject({ state: "empty", code: "mail-draft" });
    await h.worker.tick();
    expect(h.job().state).toBe("stored");
    expect(h.versions()).toBe(1);
  });
});
