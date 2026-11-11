import { EventEmitter } from "node:events";
import { connect, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Right } from "../../src/db/ops-store.js";
import { bearerIdentity } from "../../src/db/ops-store.js";
import { listen, type Listener } from "../../src/http/listen.js";
import { Hono } from "hono";
import { ApiError } from "../../src/http/errors.js";
import { holdAnswers, OpenAnswers, type HeldVariables } from "../../src/http/open-answers.js";
import { newServiceToken } from "../../src/ops/app.js";
import { jamieRequest } from "../domain/sources-fixtures.js";
import { insert, jamieSource } from "../support/db.js";
import { accessApp, AUD, body, keyedAccessApp, type AppFixture } from "./fixture.js";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** Larger than any kernel's socket buffers on loopback, so a client that does not read keeps it in the process. */
const LARGE = new Uint8Array(32 * 1024 * 1024);
const SMALL = new Uint8Array(16);

/** A listener whose answer is large unless the path is `/small`, for the grant named in `x-grant`. */
async function answering(answers: OpenAnswers, idleTimeoutMs?: number): Promise<Listener> {
  const listener = await listen(
    (request: Request, env: unknown) => {
      const grant = request.headers.get("x-grant") ?? "none";
      const answer = new URL(request.url).pathname === "/small" ? SMALL : LARGE;
      const refusal = answers.hold(grant, answer.byteLength, env);
      if (refusal !== undefined) return new Response(refusal, { status: refusal === "grant" ? 429 : 503 });
      return new Response(answer);
    },
    "127.0.0.1",
    0,
    idleTimeoutMs,
  );
  closers.push(() => listener.close());
  return listener;
}

async function status(listener: Listener, grant: string, path = "/"): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${String(listener.port)}${path}`, { headers: { "x-grant": grant } });
  await response.arrayBuffer();
  return response.status;
}

/** A client that sends its request and reads only the first chunk of the answer. */
function nonReading(listener: Listener, grant: string): Promise<Socket> {
  return new Promise((resolve) => {
    const socket = connect(listener.port, "127.0.0.1");
    socket.on("error", () => undefined);
    socket.once("connect", () => socket.write(`GET / HTTP/1.1\r\nhost: x\r\nx-grant: ${grant}\r\n\r\n`));
    socket.once("data", () => {
      socket.pause();
      resolve(socket);
    });
    closers.push(() => socket.destroy());
  });
}

describe("OpenAnswers on a listener (D432)", () => {
  it("refuses a grant over its bound while its answers are not read, and leaves other grants and small answers alone", async () => {
    const listener = await answering(new OpenAnswers(2, Number.POSITIVE_INFINITY, 1024));
    await nonReading(listener, "a");
    await nonReading(listener, "a");

    expect(await status(listener, "a")).toBe(429);
    expect(await status(listener, "a", "/small")).toBe(200);
    expect(await status(listener, "b")).toBe(200);
  });

  it("gives the place back once an answer is sent whole", async () => {
    const listener = await answering(new OpenAnswers(1, Number.POSITIVE_INFINITY, 1024));

    expect([await status(listener, "a"), await status(listener, "a"), await status(listener, "a")]).toEqual([200, 200, 200]);
  });

  it("gives the place back once the client closes its connection", async () => {
    const listener = await answering(new OpenAnswers(1, Number.POSITIVE_INFINITY, 1024));
    const socket = await nonReading(listener, "a");
    expect(await status(listener, "a")).toBe(429);

    socket.destroy();

    await vi.waitFor(async () => {
      expect(await status(listener, "a")).toBe(200);
    });
  });

  it("gives the place back once the idle timeout ends a connection that does not read", async () => {
    const listener = await answering(new OpenAnswers(1, Number.POSITIVE_INFINITY, 1024), 200);
    const socket = await nonReading(listener, "a");
    expect(await status(listener, "a")).toBe(429);

    // The client keeps its socket; only the listener's idle timeout (200 to 400 ms here) can end it.
    await vi.waitFor(
      async () => {
        expect(await status(listener, "a")).toBe(200);
      },
      { timeout: 2_000, interval: 100 },
    );
    expect(socket.destroyed).toBe(false);
  });

  it("bounds the instance when it is given a bound", async () => {
    const listener = await answering(new OpenAnswers(1, 1, 1024));
    await nonReading(listener, "a");

    expect(await status(listener, "b")).toBe(503);
  });

  it("gives a place back at once without a socket, as through app.request", () => {
    const answers = new OpenAnswers(1);

    expect([answers.hold("a", 1, undefined), answers.hold("a", 1, {})]).toEqual([undefined, undefined]);
  });
});

/** What `@hono/node-server` hands a route as `c.env.outgoing`, without a socket: the test ends the answer itself. */
function outgoing(): EventEmitter & { closed: boolean; destroyed: boolean; writableFinished: boolean } {
  return Object.assign(new EventEmitter(), { closed: false, destroyed: false, writableFinished: false });
}

function bearer(f: AppFixture, rights: Right[] = ["read", "propose"]): string {
  const token = newServiceToken();
  f.stores.ops.createGrant({ kind: "service", auth: "bearer", identity: bearerIdentity(token), scopes: ["acme"], rights, label: null });
  return token;
}

describe("GET /v1/sources/:id holds a place for a large answer (D432)", () => {
  async function setup(): Promise<{ f: AppFixture; read: (token: string, include: string, env: object) => Promise<Response> }> {
    const f = await accessApp(["acme"], { openAnswers: new OpenAnswers(1, Number.POSITIVE_INFINITY, 4096) });
    closers.push(() => {
      f.close();
    });
    const read = async (token: string, include: string, env: object): Promise<Response> =>
      f.app.request(`/v1/sources/${encodeURIComponent("jamie:m-42")}?scope=acme${include}`, { headers: { authorization: `Bearer ${token}` } }, env);
    return { f, read };
  }

  async function store(f: AppFixture, token: string): Promise<void> {
    const segments = [{ start_s: 0, speaker: "Anna", text: "Die Lieferzeit fragen wir immer zuerst ab. ".repeat(200) }];
    const response = await f.app.request("/v1/sources", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(jamieRequest({ segments })),
    });
    expect(response.status).toBe(201);
  }

  it("answers 429 answers-open with Retry-After while the grant's large answer is unsent, and 200 again once it is", async () => {
    const { f, read } = await setup();
    const anna = bearer(f);
    const bob = bearer(f);
    await store(f, anna);
    await store(f, bob);
    const first = outgoing();

    expect((await read(anna, "&include=text", { outgoing: first })).status).toBe(200);
    const refused = await read(anna, "&include=text", { outgoing: outgoing() });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("10");
    expect(await body(refused)).toMatchObject({ error: "answers-open", retry_after_s: 10 });
    expect((await read(anna, "", { outgoing: outgoing() })).status).toBe(200);
    expect((await read(bob, "&include=text", { outgoing: outgoing() })).status).toBe(200);

    first.emit("finish");

    expect((await read(anna, "&include=text", { outgoing: outgoing() })).status).toBe(200);
  });
});

describe("every route's large answer holds a place of its caller (D432)", () => {
  async function setup(answers: OpenAnswers): Promise<{ f: AppFixture; list: (token: string, env: object) => Promise<Response> }> {
    const f = await accessApp(["acme"], { openAnswers: answers });
    closers.push(() => {
      f.close();
    });
    const list = async (token: string, env: object): Promise<Response> =>
      f.app.request("/v1/proposals?scope=acme", { headers: { authorization: `Bearer ${token}` } }, env);
    return { f, list };
  }

  it("counts GET /v1/proposals per grant", async () => {
    const { f, list } = await setup(new OpenAnswers(1, Number.POSITIVE_INFINITY, 10));
    const anna = bearer(f, ["read"]);
    const bob = bearer(f, ["read"]);
    const first = outgoing();

    expect((await list(anna, { outgoing: first })).status).toBe(200);
    const refused = await list(anna, { outgoing: outgoing() });
    expect(refused.status).toBe(429);
    expect(await body(refused)).toMatchObject({ error: "answers-open", retry_after_s: 10 });
    expect((await list(bob, { outgoing: outgoing() })).status).toBe(200);

    first.emit("finish");

    const again = await list(anna, { outgoing: outgoing() });
    expect([again.status, await body(again)]).toEqual([200, { scope: "acme", proposals: [] }]);
  });

  it("answers 503 answers-busy once the instance's places are taken", async () => {
    const { f, list } = await setup(new OpenAnswers(4, 1, 10));
    const anna = bearer(f, ["read"]);
    const bob = bearer(f, ["read"]);
    expect((await list(anna, { outgoing: outgoing() })).status).toBe(200);

    const refused = await list(bob, { outgoing: outgoing() });

    expect([refused.status, refused.headers.get("retry-after")]).toEqual([503, "10"]);
    expect(await body(refused)).toMatchObject({ error: "answers-busy" });
  });
});

describe("GET /v1/export/:scope: one build per instance, one export per person (D432)", () => {
  async function setup(builds: OpenAnswers): Promise<(email: string, env: object) => Promise<Response>> {
    const f = await keyedAccessApp(["acme"], { exportBuilds: builds });
    closers.push(() => {
      f.close();
    });
    insert(f.stores.scopes.open("acme"), "source", jamieSource());
    f.person("anna@example.org", ["acme"], ["read", "decide"]);
    f.person("bert@example.org", ["acme"], ["read", "decide"]);
    return async (email, env) =>
      f.app.request("/v1/export/acme", { headers: { "cf-access-jwt-assertion": await f.sign({ email }, { aud: AUD.approval }) } }, env);
  }

  it("answers 503 export-running while another build runs, and frees the build's place once it is built, not sent", async () => {
    const builds = new OpenAnswers(1, 1);
    const exporting = await setup(builds);
    const running = builds.take("another-person");
    if (typeof running === "string") throw new Error("the build place is free");

    const refused = await exporting("bert@example.org", { outgoing: outgoing() });
    expect([refused.status, refused.headers.get("retry-after")]).toEqual([503, "60"]);
    expect(await body(refused)).toMatchObject({ error: "export-running", retry_after_s: 60 });
    running();

    expect((await exporting("anna@example.org", { outgoing: outgoing() })).status).toBe(200);
    expect(typeof builds.take("another-person")).toBe("function");
  });

  it("allows one export per person until it is sent, while another person exports", async () => {
    const exporting = await setup(new OpenAnswers(1, 1));
    const first = outgoing();

    expect((await exporting("anna@example.org", { outgoing: first })).status).toBe(200);
    const refused = await exporting("anna@example.org", { outgoing: outgoing() });
    expect(refused.status).toBe(429);
    expect(await body(refused)).toMatchObject({ error: "answers-open" });
    expect((await exporting("bert@example.org", { outgoing: outgoing() })).status).toBe(200);

    first.emit("close");

    expect((await exporting("anna@example.org", { outgoing: outgoing() })).status).toBe(200);
  });

  it("gives the place back when the build fails", async () => {
    const f = await keyedAccessApp(["acme"], { config: { backup: { kind: "copy", directory: "/nonexistent", deadman_url: "https://hc.example.org/x", retention_days: 30, max_plain_bytes: 1 } } });
    closers.push(() => {
      f.close();
    });
    f.person("anna@example.org", ["acme"], ["read", "decide"]);
    const jwt = await f.sign({ email: "anna@example.org" }, { aud: AUD.approval });
    const exporting = async (): Promise<number> => (await f.app.request("/v1/export/acme", { headers: { "cf-access-jwt-assertion": jwt } }, { outgoing: outgoing() })).status;

    expect([await exporting(), await exporting()]).toEqual([409, 409]);
  });
});

describe("the instance's budget in bytes (D432)", () => {
  it("lets one answer alone exceed the budget, refuses a second, and gives the refused grant its own place back", () => {
    const answers = new OpenAnswers(1, 10);
    const first = answers.take("a", 20);
    expect(typeof first).toBe("function");

    expect([answers.take("b", 20), answers.take("b", 20)]).toEqual(["instance", "instance"]);
    if (typeof first === "function") first();
    expect(typeof answers.take("b", 20)).toBe("function");
  });

  it("refuses a second export with 503 answers-busy while the first archive is unsent, and writes one access row", async () => {
    const f = await keyedAccessApp(["acme"], { openAnswers: new OpenAnswers(4, 100, 10) });
    closers.push(() => {
      f.close();
    });
    insert(f.stores.scopes.open("acme"), "source", jamieSource());
    f.person("anna@example.org", ["acme"], ["read", "decide"]);
    f.person("bert@example.org", ["acme"], ["read", "decide"]);
    const exporting = async (email: string): Promise<Response> =>
      f.app.request("/v1/export/acme", { headers: { "cf-access-jwt-assertion": await f.sign({ email }, { aud: AUD.approval }) } }, { outgoing: outgoing() });

    const first = await exporting("anna@example.org");
    expect([first.status, (await first.arrayBuffer()).byteLength > 100]).toEqual([200, true]);
    const refused = await exporting("bert@example.org");

    expect([refused.status, refused.headers.get("retry-after")]).toEqual([503, "10"]);
    expect(await body(refused)).toMatchObject({ error: "answers-busy" });
    const rows = f.stores.scopes.open("acme").prepare("SELECT outcome FROM search_log WHERE operation = 'export'").all();
    expect(rows).toEqual([{ outcome: 200 }]);
  });
});

describe("a refused approval page (D432)", () => {
  it("answers 429 answers-open as a page with Retry-After, not 500", async () => {
    const f = await accessApp(["acme"], { openAnswers: new OpenAnswers(1, Number.POSITIVE_INFINITY, 10) });
    closers.push(() => {
      f.close();
    });
    f.person("anna@example.org", ["acme"], ["read", "decide"]);
    const jwt = await f.sign({ email: "anna@example.org" }, { aud: AUD.approval });
    const page = async (): Promise<Response> => f.app.request("/approval", { headers: { "cf-access-jwt-assertion": jwt } }, { outgoing: outgoing() });
    expect((await page()).status).toBe(200);

    const refused = await page();

    expect([refused.status, refused.headers.get("retry-after")]).toEqual([429, "10"]);
    expect(refused.headers.get("content-type")).toContain("text/html");
    expect(await refused.text()).toContain("answers-open");
  });
});

describe("holdAnswers sizes an answer (D432)", () => {
  function app(answers: OpenAnswers, answer: () => Response): Hono<{ Variables: HeldVariables }> {
    const hono = new Hono<{ Variables: HeldVariables }>();
    hono.use("*", async (c, next) => {
      c.set("caller", { grant: { id: "a" } });
      await next();
    });
    hono.use("*", holdAnswers(answers));
    hono.get("/", () => answer());
    hono.onError((error) => new Response(null, { status: error instanceof ApiError ? error.status : 500 }));
    return hono;
  }

  it("by its content-length without reading the body", async () => {
    const answers = new OpenAnswers(1, Number.POSITIVE_INFINITY, 1000);
    const hono = app(answers, () => new Response("short", { headers: { "content-length": "2000" } }));

    expect((await hono.request("/", {}, { outgoing: outgoing() })).status).toBe(200);
    expect((await hono.request("/", {}, { outgoing: outgoing() })).status).toBe(429);
  });

  it("not at all for an event stream", async () => {
    const answers = new OpenAnswers(1, Number.POSITIVE_INFINITY, 10);
    const hono = app(answers, () => new Response("data: ".repeat(100), { headers: { "content-type": "text/event-stream" } }));
    const statuses = [(await hono.request("/", {}, { outgoing: outgoing() })).status, (await hono.request("/", {}, { outgoing: outgoing() })).status];

    expect(statuses).toEqual([200, 200]);
  });
});
