import { afterEach, describe, expect, it, vi } from "vitest";
import type { Right } from "../../src/db/ops-store.js";
import { bearerIdentity } from "../../src/db/ops-store.js";
import { SOURCES_BODY_LIMIT } from "../../src/http/route-context.js";
import { SOURCES_READ_TIMEOUT_MS } from "../../src/http/routes/sources.js";
import { newServiceToken } from "../../src/ops/app.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { accessApp, type AppFixture } from "./fixture.js";

/**
 * `POST /v1/sources` checks the right and reserves a place before a byte is read (architecture.md 6.2, D429). On a
 * route that reads first, every test here hangs or answers otherwise, so each fails without that order.
 */

const fixtures: AppFixture[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const f of fixtures.splice(0)) f.close();
});

async function setup(): Promise<AppFixture> {
  const f = await accessApp();
  fixtures.push(f);
  return f;
}

function bearer(f: AppFixture, rights: Right[] = ["read", "propose"]): string {
  const token = newServiceToken();
  f.stores.ops.createGrant({ kind: "service", auth: "bearer", identity: bearerIdentity(token), scopes: ["acme"], rights, label: null });
  return token;
}

const BUSY = { error: "source-busy", message: "Other sources are being stored. Try again in 90 s.", retry_after_s: 90 };

function send(f: AppFixture, token: string, body: string | ReadableStream<Uint8Array>, headers: Record<string, string> = {}): Promise<Response> {
  return Promise.resolve(
    f.app.request("/v1/sources", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
      body,
      duplex: "half",
    }),
  );
}

/** A body that counts every pull and never ends. */
function endless(onPull: () => void): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(
    {
      pull: () => {
        onPull();
        return new Promise(() => undefined);
      },
    },
    { highWaterMark: 0 },
  );
}

/** A request declaring the full limit, whose body arrives when the test says so. */
function held(f: AppFixture, token: string): { answer: Promise<Response>; finish(text: string): void } {
  let control: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      control = controller;
    },
  });
  return {
    answer: send(f, token, stream, { "content-length": String(SOURCES_BODY_LIMIT) }),
    finish: (text) => {
      control?.enqueue(new TextEncoder().encode(text));
      control?.close();
    },
  };
}

/** Another mail per call, so a probe never repeats the held request's source. */
let probes = 0;
function probe(): string {
  probes += 1;
  const source = { kind: "mail", id: `mail:<probe-${String(probes)}@example.org>`, title: "Probe", occurred_at: "2026-03-12T09:00:00Z", sender: null, thread: null, link: null };
  return JSON.stringify(mailRequest({ source }));
}

describe("POST /v1/sources: the right before the body (D429)", () => {
  it("a grant without propose gets 403 and its endless body is never pulled", { timeout: 5_000 }, async () => {
    const f = await setup();
    let pulled = 0;
    const response = await send(f, bearer(f, ["read"]), endless(() => (pulled += 1)));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "channel-not-allowed" });
    expect(pulled).toBe(0);
  });

  it("a grant without propose gets 403 for a declared 5 MiB, nothing read", { timeout: 5_000 }, async () => {
    const f = await setup();
    let pulled = 0;
    const response = await send(f, bearer(f, ["read"]), endless(() => (pulled += 1)), { "content-length": String(5 * 1024 * 1024) });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "channel-not-allowed" });
    expect(pulled).toBe(0);
  });
});

describe("POST /v1/sources: the read budget (D429)", () => {
  it("a grant holds at most a third of the instance: with one body at the full limit its next, undeclared one is 503 source-busy while it is read, and the place is back after a success", async () => {
    const f = await setup();
    const token = bearer(f);
    const holder = held(f, token);
    await vi.waitFor(async () => {
      const busy = await send(f, token, probe());
      expect(busy.status).toBe(503);
      expect(busy.headers.get("retry-after")).toBe("90");
      // Refused while its body streams: the rest of it must not be read as a next request.
      expect(busy.headers.get("connection")).toBe("close");
      expect(await busy.json()).toEqual(BUSY);
    });
    // A declared length is refused before a byte is read, so its endless body is never pulled.
    let pulled = 0;
    const declared = await send(f, token, endless(() => (pulled += 1)), { "content-length": "100" });
    expect(declared.status).toBe(503);
    expect(await declared.json()).toEqual(BUSY);
    expect(pulled).toBe(0);
    // Another grant is not held by this one's budget.
    expect((await send(f, bearer(f), probe())).status).toBe(201);
    holder.finish(JSON.stringify(mailRequest()));
    expect((await holder.answer).status).toBe(201);
    expect((await send(f, token, probe())).status).toBe(201);
  });

  it("a body is read only up to its declared length: more is 413", async () => {
    const f = await setup();
    const response = await send(f, bearer(f), probe(), { "content-length": "10" });
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "payload-too-large" });
  });

  it("a declared length one byte over 10 MiB is 413 before a byte is read", { timeout: 5_000 }, async () => {
    const f = await setup();
    let pulled = 0;
    const response = await send(f, bearer(f), endless(() => (pulled += 1)), { "content-length": String(SOURCES_BODY_LIMIT + 1) });
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "payload-too-large" });
    expect(pulled).toBe(0);
  });

  it("the instance holds three bodies at the full limit, and a refused body gives its place back", async () => {
    const f = await setup();
    const holders = [held(f, bearer(f)), held(f, bearer(f)), held(f, bearer(f))];
    const fourth = bearer(f);
    await vi.waitFor(async () => {
      expect((await send(f, fourth, probe())).status).toBe(503);
    });
    holders[0]?.finish("{not json");
    expect((await holders[0]?.answer)?.status).toBe(400);
    expect((await send(f, fourth, probe())).status).toBe(201);
    holders[1]?.finish(JSON.stringify({ ...mailRequest(), scope: "beta" }));
    expect((await holders[1]?.answer)?.status).toBe(403);
    holders[2]?.finish(JSON.stringify(mailRequest()));
    expect((await holders[2]?.answer)?.status).toBe(201);
  });

  it("a body that does not arrive in time is 408 read-timeout, and the place is free again", async () => {
    const f = await setup();
    const token = bearer(f);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stalled = send(f, token, endless(() => undefined));
    await vi.advanceTimersByTimeAsync(SOURCES_READ_TIMEOUT_MS);
    const answer = await stalled;
    expect(answer.status).toBe(408);
    expect(await answer.json()).toEqual({ error: "read-timeout" });
    vi.useRealTimers();
    expect((await send(f, token, probe())).status).toBe(201);
  });
});
