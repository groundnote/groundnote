import { EventEmitter } from "node:events";
import { connect, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Right } from "../../src/db/ops-store.js";
import { bearerIdentity } from "../../src/db/ops-store.js";
import { listen, type Listener } from "../../src/http/listen.js";
import { OpenAnswers } from "../../src/http/open-answers.js";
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
      if (!answers.hold(grant, answer.byteLength, env)) return new Response("open", { status: 429 });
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

    expect(await status(listener, "b")).toBe(429);
  });

  it("gives a place back at once without a socket, as through app.request", () => {
    const answers = new OpenAnswers(1);

    expect([answers.hold("a", 1, undefined), answers.hold("a", 1, {})]).toEqual([true, true]);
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

  it("writes no access row for a refused read", async () => {
    const { f, read } = await setup();
    const anna = bearer(f);
    await store(f, anna);
    await read(anna, "&include=text", { outgoing: outgoing() });
    await read(anna, "&include=text", { outgoing: outgoing() });

    const rows = f.stores.scopes.open("acme").prepare("SELECT outcome FROM search_log WHERE operation = 'read_source'").all();
    expect(rows).toEqual([{ outcome: 200 }]);
  });
});

describe("GET /v1/export/:scope runs one export at a time (D432)", () => {
  it("answers 503 export-running while another export is unsent, and 200 once its connection is closed", async () => {
    const f = await keyedAccessApp(["acme"]);
    closers.push(() => {
      f.close();
    });
    insert(f.stores.scopes.open("acme"), "source", jamieSource());
    f.person("anna@example.org", ["acme"], ["read", "decide"]);
    f.person("bert@example.org", ["acme"], ["read", "decide"]);
    const exporting = async (email: string, env: object): Promise<Response> =>
      f.app.request("/v1/export/acme", { headers: { "cf-access-jwt-assertion": await f.sign({ email }, { aud: AUD.approval }) } }, env);
    const first = outgoing();

    expect((await exporting("anna@example.org", { outgoing: first })).status).toBe(200);
    const refused = await exporting("bert@example.org", { outgoing: outgoing() });
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect(await body(refused)).toMatchObject({ error: "export-running", retry_after_s: 60 });

    first.emit("close");

    expect((await exporting("bert@example.org", { outgoing: outgoing() })).status).toBe(200);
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
