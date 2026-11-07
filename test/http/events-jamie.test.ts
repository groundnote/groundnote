import { createHmac } from "node:crypto";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { EVENTS_BODY_LIMIT } from "../../src/http/routes/events.js";
import { FEEDER_ENV, jamieFeeder, recording, WEBHOOK_SECRET } from "../support/feeders.js";
import { accessApp, type AppFixture } from "./fixture.js";

const AT = new Date("2026-11-05T12:00:00.000Z");
const NOW_S = AT.getTime() / 1000;
const PATH = "/v1/events/jamie/jamie-one";
const BODY = recording("jamie-delivery.json");

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

async function app(config: Record<string, unknown> = {}, now: () => Date = () => AT): Promise<AppFixture> {
  const graph = { id: "graph-one", kind: "graph", tenant_id: "00000000-0000-4000-8000-000000000001", client_id: "00000000-0000-4000-8000-000000000002", mailboxes: [{ address: "post@example.org", scope: "acme", folders: ["inbox"] }] };
  const f = await accessApp(["acme"], {
    now,
    config: { feeders: [jamieFeeder(), graph], ...config },
    env: { ...FEEDER_ENV, GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_SECRET: "client-secret-value", GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_STATE: "client-state-value-0123456789012345" },
  });
  fixtures.push(f);
  return f;
}

function sign(body: string | Buffer, t: number = NOW_S, secret: string = WEBHOOK_SECRET): string {
  const v0 = createHmac("sha256", secret).update(`${String(t)}.`).update(body).digest("hex");
  return `t=${String(t)},v0=${v0}`;
}

function headers(body: string | Buffer, changes: Record<string, string> = {}): Record<string, string> {
  return { "content-type": "application/json", "x-jamie-signature": sign(body), "jamie-delivery": "delivery-1", "jamie-event": "meeting.completed", ...changes };
}

const without = (head: Record<string, string>, name: string): Record<string, string> => Object.fromEntries(Object.entries(head).filter(([key]) => key !== name));

const post = (f: AppFixture, body: string, head: Record<string, string> = headers(body), path = PATH): Promise<Response> =>
  Promise.resolve(f.app.request(path, { method: "POST", headers: head, body }));

interface Job {
  dedupe: string;
  kind: string;
  state: string;
  locator: string;
}
const jobs = (f: AppFixture): Job[] => f.stores.ops.db.prepare("SELECT dedupe, kind, state, locator FROM feeder_job").all() as Job[];

/** Everything in ops.sqlite as text. */
function opsDump(f: AppFixture): string {
  const tables = f.stores.ops.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'feeder_%'").all() as { name: string }[];
  return JSON.stringify(tables.map(({ name }) => f.stores.ops.db.prepare(`SELECT * FROM "${name}"`).all()));
}

async function expectBare401(response: Response): Promise<void> {
  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toBeNull();
  expect(await response.json()).toEqual({ error: "unauthorized" });
}

describe("POST /v1/events/jamie/:feeder", () => {
  it("queues a job from a good delivery, without any grant", async () => {
    const f = await app();
    const response = await post(f, BODY);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: true });
    expect(jobs(f)).toEqual([{ dedupe: `signed:${sign(BODY).replace("t=", "").replace(",v0=", ",")}`, kind: "jamie-meeting", state: "queued", locator: JSON.stringify({ start_time: "2026-11-05T09:00:00.000Z", user_id: "user-1" }) }]);
    const cursor = f.stores.ops.db.prepare("SELECT at FROM feeder_cursor WHERE feeder = 'jamie-one' AND stream = 'events'").get() as { at: string };
    expect(cursor.at).toBe(AT.toISOString());
  });

  it("holds no substring of title, transcript, summary or participant in ops.sqlite or the log", async () => {
    const f = await app();
    await post(f, BODY);
    await post(f, "not json", headers("not json", { "jamie-delivery": "delivery-2" }));
    await post(f, BODY, { ...headers(BODY), "x-jamie-signature": sign(BODY, NOW_S, "a-wrong-secret-of-enough-length") });
    const dump = `${opsDump(f)}\n${f.logs.join("\n")}`;
    expect(BODY).toContain("Geheimwort");
    for (const secret of ["Geheimwort", "anna.beispiel", WEBHOOK_SECRET]) expect(dump).not.toContain(secret);
  });

  it.each<[string, (b: string) => Record<string, string>]>([
    ["a wrong signature", (b) => headers(b, { "x-jamie-signature": sign(b, NOW_S, "a-wrong-secret-of-enough-length") })],
    ["a missing signature", (b) => without(headers(b), "x-jamie-signature")],
    ["a malformed signature", (b) => headers(b, { "x-jamie-signature": `t=abc,v0=${"0".repeat(64)}` })],
    ["an upper-case digest", (b) => headers(b, { "x-jamie-signature": sign(b).toUpperCase() })],
    ["a stale signature", (b) => headers(b, { "x-jamie-signature": sign(b, NOW_S - 301) })],
    ["a signature from the future", (b) => headers(b, { "x-jamie-signature": sign(b, NOW_S + 301) })],
  ])("refuses %s with a bare 401 and no job", async (_name, head) => {
    const f = await app();
    await expectBare401(await post(f, BODY, head(BODY)));
    expect(jobs(f)).toEqual([]);
  });

  it("accepts a signature exactly at the tolerance", async () => {
    const f = await app();
    expect((await post(f, BODY, headers(BODY, { "x-jamie-signature": sign(BODY, NOW_S - 300) }))).status).toBe(202);
  });

  it("refuses a tampered body", async () => {
    const f = await app();
    const tampered = BODY.replace("user-1", "user-2");
    await expectBare401(await post(f, tampered, headers(BODY)));
    expect(jobs(f)).toEqual([]);
  });

  it("signs the raw bytes, not a decoded text", async () => {
    const f = await app();
    const bytes = Buffer.from([...Buffer.from(BODY), 0xff]);
    const response = await f.app.request(PATH, { method: "POST", headers: headers(bytes), body: bytes });
    expect(response.status).toBe(202);
  });

  it.each<[string, Record<string, string>]>([
    ["a bad signature header", { "x-jamie-signature": "garbage" }],
    ["a stale one", { "x-jamie-signature": sign("x", NOW_S - 1000) }],
  ])("reads no byte of the body for %s", async (_name, changes) => {
    const f = await app();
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
    const request = new Request(`https://groundnote.example.org${PATH}`, { method: "POST", headers: headers("x", changes), body, duplex: "half" });
    await expectBare401(await f.app.request(request));
    expect(pulled).toBe(0);
    expect(request.bodyUsed).toBe(false);
  });

  it("answers 401, not 413, to an oversize body without a signature", async () => {
    const f = await app();
    const response = await f.app.request(PATH, { method: "POST", headers: { "content-length": String(EVENTS_BODY_LIMIT + 1) }, body: "x" });
    await expectBare401(response);
  });

  it("answers 413 to an oversize body with a valid header, declared or real, and queues nothing", async () => {
    const f = await app();
    const declared = await f.app.request(PATH, { method: "POST", headers: { ...headers("x"), "content-length": String(EVENTS_BODY_LIMIT + 1) }, body: "x" });
    expect(declared.status).toBe(413);
    expect(await declared.json()).toEqual({ error: "payload-too-large" });
    const big = Buffer.alloc(EVENTS_BODY_LIMIT + 1, 0x20);
    const chunked = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(big);
        controller.close();
      },
    });
    const request = new Request(`https://groundnote.example.org${PATH}`, { method: "POST", headers: headers(big), body: chunked, duplex: "half" });
    expect((await f.app.request(request)).status).toBe(413);
    expect(jobs(f)).toEqual([]);
  });

  it("takes a body at the limit", async () => {
    const f = await app();
    const atLimit = Buffer.alloc(EVENTS_BODY_LIMIT, 0x20);
    expect((await f.app.request(PATH, { method: "POST", headers: headers(atLimit), body: atLimit })).status).toBe(202);
  });

  it("answers the same 404 to an unknown id and a feeder of the wrong kind, and reads nothing", async () => {
    const f = await app();
    const unknown = await post(f, BODY, headers(BODY), "/v1/events/jamie/nobody");
    const wrongKind = await post(f, BODY, headers(BODY), "/v1/events/jamie/graph-one");
    expect(unknown.status).toBe(404);
    expect(wrongKind.status).toBe(404);
    const [a, b] = [await unknown.text(), await wrongKind.text()];
    expect(a).toBe(b);
    expect(JSON.parse(a)).toEqual({ error: "not-found" });
  });

  it("spends the feeder's budget on valid deliveries only, and over it reads nothing", async () => {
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
    const request = new Request(`https://groundnote.example.org${PATH}`, { method: "POST", headers: headers(BODY), body, duplex: "half" });
    const limited = await f.app.request(request);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "rate-limited" });
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(pulled).toBe(0);
    expect(request.bodyUsed).toBe(false);
  });

  it("a replay is a no-op, also under another jamie-delivery, which is outside the HMAC", async () => {
    const f = await app();
    await post(f, BODY);
    expect((await post(f, BODY)).status).toBe(202);
    expect((await post(f, BODY, headers(BODY, { "jamie-delivery": "made-up" }))).status).toBe(202);
    expect((await post(f, BODY, without(headers(BODY), "jamie-delivery"))).status).toBe(202);
    expect(jobs(f)).toHaveLength(1);
  });

  it("ignores another event with 202 and no job", async () => {
    const f = await app();
    expect((await post(f, BODY, headers(BODY, { "jamie-event": "meeting.updated" }))).status).toBe(202);
    expect(jobs(f)).toEqual([]);
  });

  it.each([["not json"], ['{"data":{}}'], ['{"data":{"startTime":"gestern","user":{"id":"u"}}}'], ['{"data":{"startTime":"2026-11-05T09:00:00Z","user":{"id":""}}}']])("takes an unusable payload with 202 and no job: %s", async (body) => {
    const f = await app();
    expect((await post(f, body)).status).toBe(202);
    expect(jobs(f)).toEqual([]);
  });

  it("logs a rejection at most once a minute per counter, with the counter name only", async () => {
    let at = AT;
    const f = await app({}, () => at);
    for (let i = 0; i < 3; i += 1) await post(f, BODY, { "x-jamie-signature": "garbage" });
    const rejected = (): string[] => f.logs.filter((line) => line.includes('"event":"event-rejected"'));
    expect(rejected()).toHaveLength(1);
    expect(rejected()[0]).toContain('"counter":"signature_rejected"');
    at = new Date(AT.getTime() + 60_000);
    await post(f, BODY, { "x-jamie-signature": "garbage" });
    expect(rejected()).toHaveLength(2);
  });

  it("the header fuzz only ever gets 401", async () => {
    const f = await app({ limits: { event_rejections_per_minute: 100_000 } });
    const printable = fc.string({ maxLength: 200, unit: fc.integer({ min: 0x21, max: 0x7e }).map((c) => String.fromCharCode(c)) });
    const near = fc.tuple(fc.integer({ min: 0, max: 2_000_000_000 }), fc.string({ maxLength: 70, unit: fc.constantFrom("0", "1", "9", "a", "f", "A", "F") })).map(([t, v]) => `t=${String(t)},v0=${v}`);
    await fc.assert(
      fc.asyncProperty(fc.oneof(printable, near), async (signature) => {
        const response = await post(f, BODY, headers(BODY, { "x-jamie-signature": signature }));
        expect(response.status).toBe(401);
      }),
      { numRuns: 200 },
    );
    expect(jobs(f)).toEqual([]);
  });

  it("the other two event paths need no credential either", async () => {
    const f = await app();
    for (const path of ["/v1/events/graph/graph-one", "/v1/events/graph/graph-one/lifecycle"]) {
      const response = await f.app.request(path, { method: "POST", body: "{}" });
      expect(response.status).toBe(202);
      expect(response.headers.get("www-authenticate")).toBeNull();
    }
  });

  it("any other path under /v1/events stays in the api channel", async () => {
    const f = await app();
    expect((await f.app.request("/v1/events/jamie/jamie-one/more", { method: "POST" })).status).toBe(401);
  });
});
