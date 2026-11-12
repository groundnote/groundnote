import { createHmac } from "node:crypto";
import { connect, type Socket } from "node:net";
import { expect, vi } from "vitest";
import { listen, type Listener } from "../../src/http/listen.js";
import { FEEDER_ENV, jamieFeeder, recording, WEBHOOK_SECRET } from "../support/feeders.js";
import { GRAPH_ENV, graphFeeder } from "../support/graph.js";
import { accessApp, type AppFixture } from "./fixture.js";

export const AT = new Date("2026-11-05T12:00:00.000Z");
export const NOW_S = AT.getTime() / 1000;
export const JAMIE = "/v1/events/jamie/jamie-one";
export const GRAPH = "/v1/events/graph/graph-one";
export const BODY = recording("jamie-delivery.json");

export const fixtures: AppFixture[] = [];
export const listeners: Listener[] = [];
export const sockets: Socket[] = [];
export async function closeOpened(): Promise<void> {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(listeners.splice(0).map((l) => l.close()));
  for (const f of fixtures.splice(0)) f.close();
}

export const sign = (body: string | Buffer, t: number = NOW_S): string => `t=${String(t)},v0=${createHmac("sha256", WEBHOOK_SECRET).update(`${String(t)}.`).update(body).digest("hex")}`;
export const signed = (body: string): Record<string, string> => ({ "content-type": "application/json", "x-jamie-signature": sign(body), "jamie-event": "meeting.completed" });

export async function app(limits: Record<string, unknown>): Promise<AppFixture> {
  const f = await accessApp(["acme"], { now: () => AT, config: { feeders: [jamieFeeder(), graphFeeder()], limits: { event_rejections_per_minute: 1000, event_reads_per_address: 1000, ...limits } }, env: { ...FEEDER_ENV, ...GRAPH_ENV } });
  fixtures.push(f);
  return f;
}

export async function served(f: AppFixture): Promise<number> {
  const listener = await listen(f.app.fetch, "127.0.0.1", 0);
  listeners.push(listener);
  return listener.port;
}

export interface Open {
  socket: Socket;
  /** All that came back, once the server closed the connection. */
  closed: Promise<string>;
}

/** A request that stops after `sent` bytes of its declared body, on a socket of its own. */
export function hold(port: number, path: string, head: Record<string, string>, declared: number | null, sent = "{"): Open {
  const socket = connect(port, "127.0.0.1");
  sockets.push(socket);
  let answer = "";
  socket.on("data", (data) => {
    answer += data.toString();
  });
  const closed = new Promise<string>((done) => {
    socket.on("close", () => {
      done(answer);
    });
    socket.on("error", () => undefined);
  });
  const lines = Object.entries({ host: "x", ...head, ...(declared === null ? { "transfer-encoding": "chunked" } : { "content-length": String(declared) }) }).map(([k, v]) => `${k}: ${v}`);
  socket.write(`POST ${path} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n${declared === null ? `${sent.length.toString(16)}\r\n${sent}\r\n` : sent}`);
  return { socket, closed };
}

export const statusOf = (answer: string): number => Number(/^HTTP\/1\.1 (\d{3})/.exec(answer)?.[1]);

export const postDelivery = (port: number, body: string = BODY, path: string = JAMIE): Promise<Response> => fetch(`http://127.0.0.1:${String(port)}${path}`, { method: "POST", headers: signed(body), body });

/** Waits until the holders have their places: only then does a delivery get a 429. */
export async function untilRefused(port: number): Promise<Response> {
  let refused: Response | undefined;
  await vi.waitFor(async () => {
    const response = await postDelivery(port);
    expect(response.status).toBe(429);
    refused = response;
  });
  if (refused === undefined) throw new Error("not refused");
  return refused;
}

export const jobs = (f: AppFixture): number => (f.stores.ops.db.prepare("SELECT count(*) AS n FROM feeder_job").get() as { n: number }).n;
export const counters = (f: AppFixture): string => f.logs.filter((line) => line.includes("reads_limited")).join("\n");
