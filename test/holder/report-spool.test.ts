import { mkdirSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ChannelQueue, type ChannelAnswer, type ChannelPort } from "../../src/holder/client.js";
import type { EventInput } from "../../src/holder/event-schema.js";
import { BoundedOnce } from "../../src/holder/events.js";
import { OUTCOME_SPOOL, OUTCOMES_PATH, ReleaseOutcomes } from "../../src/holder/outcomes.js";
import { HeldRevocations } from "../../src/holder/revocations.js";
import { releaseWiring, type ReleaseWiring } from "../../src/holder/run.js";
import { HolderError, type ReleaseBlock } from "../../src/holder/config.js";
import { REPORT_SPOOL, REPORT_SPOOL_LINES, ReportSpool, type DroppedReport } from "../../src/holder/reports.js";
import { readSpool, SignedLine, SPOOL_DIR, type OpenedState } from "../../src/holder/state.js";
import { generateChannelTls } from "../../src/keys/channel-tls.js";
import { jsonLogger } from "../../src/log.js";
import { REPORTS_PATH, SpawnBudget, type ReleaseTask } from "../../src/sealed/channel.js";
import { UNREPORTED_AFTER_MS, UNREPORTED_WINDOW_MS } from "../../src/ops/keyholder-app.js";
import { readRelease, unreportedReleases } from "../../src/sealed/releases.js";
import { KEYGEN } from "../helpers/sealed-keys.js";
import { NOW, tempDir } from "../support/db.js";
import { client, close, holderKeys, holderState, host, listAcme, listener, ownDecrypt, poll, releaseConfig, request, useReleaseHost, VALUE, valueForms, type Host } from "./release-host-fixtures.js";

// The report spool of the always-on holder (issue #411): a delivery report the host answers `503 keyholder-busy`, while
// another request of the same holder holds its one spawn place, stays in the spool and lands at a later pass. Against the
// fake host over the real channel listener and a local TLS endpoint with a key made in the test. Holders, keys, grants
// and values are invented.

useReleaseHost();

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

/** A local TLS endpoint that answers 201. */
async function endpoint(): Promise<ReleaseBlock["endpoints"]> {
  const tls = generateChannelTls(new Date());
  const server = createServer({ key: tls.keyPem, cert: tls.certPem }, (req, res: ServerResponse) => {
    req.on("data", () => undefined);
    req.on("end", () => {
      res.writeHead(201).end();
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return [{ id: "tax-office", url: `https://127.0.0.1:${String((server.address() as AddressInfo).port)}/inbox`, spki_sha256: tls.spki_sha256 }];
}

/** What reached the channel, by path and status, in order; the hook may answer a request itself instead of the host. */
type Hook = (path: string) => ChannelAnswer | null;

interface Rig {
  f: Host;
  port: number;
  state: OpenedState;
  wiring: ReleaseWiring;
  task: ReleaseTask;
  events: EventInput[];
  /** Every request of the holder after the poll, as `<path> <status>`. */
  seen: string[];
  /** The host's spawn places: the test takes the holder's own place, as a request of the holder beside the queue does. */
  budget: SpawnBudget;
  endpoints: ReleaseBlock["endpoints"];
}

function wired(f: Host, port: number, state: OpenedState, endpoints: ReleaseBlock["endpoints"], seen: string[], events: EventInput[], hook: { answer: Hook }): ReleaseWiring {
  const plain = client(f, port);
  const recording: ChannelPort = {
    request: async (method, path, body, signal, read) => {
      const own = hook.answer(path);
      const answer = own ?? (await plain.request(method, path, body, signal, read));
      seen.push(`${path} ${String(answer.status)}`);
      return answer;
    },
    postFrame: (path, frame, signal) => plain.postFrame(path, frame, signal),
  };
  const run = new AbortController();
  const made = releaseWiring({
    config: releaseConfig(port, endpoints),
    keygen: KEYGEN,
    signEnv: { HOME: tempDir("holder-home-") },
    state,
    held: new HeldRevocations(state),
    channel: new ChannelQueue({ client: recording, signal: run.signal }),
    decrypt: ownDecrypt(),
    gate: () => Promise.resolve("ok"),
    now: () => f.clock.now,
    signal: run.signal,
    send: (sent) => {
      events.push(...sent);
      return Promise.resolve();
    },
    once: new BoundedOnce(),
    log: jsonLogger(() => undefined),
  });
  if (made === null) throw new Error("the wiring was not made with the release block");
  return made;
}

async function rig(hook: { answer: Hook } = { answer: () => null }): Promise<Rig> {
  const f = await host();
  const budget = new SpawnBudget();
  const { port } = await listener(f, undefined, budget);
  const state = await holderState();
  await listAcme(state);
  await request(f);
  const task = await poll(client(f, port), state);
  const endpoints = await endpoint();
  const seen: string[] = [];
  const events: EventInput[] = [];
  return { f, port, state, wiring: wired(f, port, state, endpoints, seen, events, hook), task, events, seen, budget, endpoints };
}

/** Takes the holder's one spawn place on the host right before its report goes, as a request of the holder beside the queue does. */
function takePlace(r: Pick<Rig, "budget">, hook: { answer: Hook }): { free: () => void } {
  const held: { release: (() => void) | null } = { release: null };
  hook.answer = (path) => {
    if (path === REPORTS_PATH && held.release === null) held.release = r.budget.acquire(holderKeys().id);
    return null;
  };
  return {
    free: () => {
      if (held.release === null) throw new Error("the place was not taken");
      held.release();
    },
  };
}

const reportAt = (r: Pick<Rig, "f" | "task">): unknown => readRelease(r.f.stores.scopes.open("acme"), r.task.release_id)?.report ?? null;

const spoolOf = (state: OpenedState): string[] => readSpool(state.dir, REPORT_SPOOL);

describe("the report spool of the always-on holder (issue #411)", () => {
  it("a report answered 503 keyholder-busy beside the holder's own request stays spooled and lands at the next pass", async () => {
    const hook = { answer: (): ChannelAnswer | null => null };
    const r = await rig(hook);
    // The outcome is stored; right then another request of the same holder (a relay, a verify) takes its one place.
    const taken = takePlace(r, hook);
    expect(await r.wiring.toEndpoint(r.task)).toMatchObject({ verdict: "released", delivery: { delivered: true } });
    expect(r.seen).toEqual([`${OUTCOMES_PATH} 201`, `${REPORTS_PATH} 503`]);
    expect(reportAt(r)).toBeNull();
    const spooled = spoolOf(r.state).join("\n");
    expect(spoolOf(r.state)).toHaveLength(1);
    expect(JSON.parse(SignedLine.parse(JSON.parse(spooled)).statement)).toEqual({ v: 1, instance: "inst-a", scope: "acme", holder: holderKeys().id, release_id: r.task.release_id, op: r.f.op, sink: r.task.sink, delivered_at: r.f.clock.now.toISOString() });
    expect(valueForms(VALUE).map((form) => Buffer.from(spooled, "utf8").includes(form))).toEqual([false, false, false, false]);

    // The other request ends; the next pass, as the request loop runs it before each ask, sends the same bytes.
    taken.free();
    await r.wiring.outcomes.flush();
    expect(r.seen.slice(2)).toEqual([`${REPORTS_PATH} 201`]);
    expect(reportAt(r)).toMatchObject({ holder: holderKeys().id, at: r.f.clock.now.toISOString() });
    expect(spoolOf(r.state)).toEqual([]);
    expect(r.events.map((event) => event.code)).toEqual(["sealed-release"]);
  });

  it("the spooled report survives a restart of the holder and lands from the new process", async () => {
    const hook = { answer: (): ChannelAnswer | null => null };
    const r = await rig(hook);
    const taken = takePlace(r, hook);
    await r.wiring.toEndpoint(r.task);
    expect(reportAt(r)).toBeNull();
    const dir = r.state.dir;
    await close(r.state);
    taken.free();

    const state = await holderState(dir);
    const seen: string[] = [];
    const wiring = wired(r.f, r.port, state, r.endpoints, seen, [], { answer: () => null });
    await wiring.outcomes.flush();
    expect(seen).toEqual([`${REPORTS_PATH} 201`]);
    expect(reportAt(r)).toMatchObject({ holder: holderKeys().id });
    expect(spoolOf(state)).toEqual([]);
  });

  it("a report is not sent while its outcome is still in the outcome spool, and goes right after it", async () => {
    let busy = true;
    const r = await rig({ answer: (path) => (busy && path === OUTCOMES_PATH ? { status: 503, body: { error: "keyholder-busy" } } : null) });
    expect(await r.wiring.toEndpoint(r.task)).toMatchObject({ verdict: "released", delivery: { delivered: true }, report: "spooled" });
    // Both passes of the release held the outcome; the report, which the host would refuse before it, never went out.
    expect(r.seen.every((line) => line.startsWith(OUTCOMES_PATH))).toBe(true);
    busy = false;
    await r.wiring.outcomes.flush();
    expect(r.seen.filter((line) => !line.endsWith(" 503"))).toEqual([`${OUTCOMES_PATH} 201`, `${REPORTS_PATH} 201`]);
    expect(reportAt(r)).toMatchObject({ holder: holderKeys().id });
  });

  it("a final refusal drops the report from the spool and is sent as sealed-release-report-refused with the host's code", async () => {
    const r = await rig({ answer: (path) => (path === REPORTS_PATH ? { status: 409, body: { error: "sealed-report-exists" } } : null) });
    expect(await r.wiring.toEndpoint(r.task)).toMatchObject({ verdict: "released", report: "dropped" });
    expect(spoolOf(r.state)).toEqual([]);
    expect(r.events).toEqual([{ code: "sealed-release-report-refused", scope: "acme", op: r.f.op, reason: "sealed-report-exists" }, { code: "sealed-release", scope: "acme", op: r.f.op, ref: r.task.ref }]);
    await r.wiring.outcomes.flush();
    expect(r.seen.filter((line) => line.startsWith(REPORTS_PATH))).toHaveLength(1);
  });

  it("a report older than the spool's bound is dropped unsent and sent as sealed-release-unreported (expired)", async () => {
    let busy = true;
    const r = await rig({ answer: (path) => (busy && path === REPORTS_PATH ? { status: 503, body: { error: "keyholder-busy" } } : null) });
    expect(await r.wiring.toEndpoint(r.task)).toMatchObject({ report: "spooled" });
    busy = false;
    r.f.clock.now = new Date(r.f.clock.now.getTime() + 8 * 24 * 60 * 60_000);
    await r.wiring.outcomes.flush();
    expect(r.seen.filter((line) => line.startsWith(REPORTS_PATH))).toEqual([`${REPORTS_PATH} 503`]);
    expect(spoolOf(r.state)).toEqual([]);
    expect(r.events).toContainEqual({ code: "sealed-release-unreported", scope: "acme", op: r.f.op, reason: "sealed-holder-report-expired" });
  });
});

/** A signed report line of an invented release, as the spool keeps it; the signature is not checked here. */
const line = (n: number, at: Date = NOW): string =>
  JSON.stringify({ statement: JSON.stringify({ v: 1, instance: "inst-a", scope: "acme", holder: holderKeys().id, release_id: `rel-${String(n).padStart(12, "0")}`, op: "op-aaaaaaaaaaa1", sink: "endpoint:tax-office", delivered_at: at.toISOString() }), signature: "invented-signature" });

/** The spool over a real state, its POSTs answered as the test says: what was posted, and what the port heard. */
async function unit(answer: (n: number) => Promise<ChannelAnswer>): Promise<{ spool: ReportSpool; state: OpenedState; posts: number[]; dropped: DroppedReport[]; passes: number }> {
  const state = await holderState();
  const posts: number[] = [];
  const dropped: DroppedReport[] = [];
  const heard = { passes: 0 };
  const spool = new ReportSpool({
    state,
    client: {
      request: (_method, _path, body) => {
        const n = Number(/rel-0*(\d+)/.exec(SignedLine.parse(body).statement)?.[1]);
        posts.push(n);
        return answer(n);
      },
    },
    now: () => NOW,
    unreported: (pass) => {
      heard.passes += 1;
      dropped.push(...pass);
    },
  });
  return {
    spool,
    state,
    posts,
    dropped,
    get passes() {
      return heard.passes;
    },
  };
}

const lines = spoolOf;

describe("the answers and bounds of the report spool (issue #411)", () => {
  it("201 and 200 settle a report; 503, any 5xx, 401 and a channel failure hold it with every report after it", async () => {
    for (const held of [{ status: 503, body: { error: "keyholder-busy" } }, { status: 503, body: { error: "scope-locked" } }, { status: 500, body: null }, { status: 401, body: { error: "keyholder-auth" } }, null]) {
      const u = await unit((n) => (n === 1 ? Promise.resolve({ status: 201, body: null }) : held === null ? Promise.reject(new HolderError("sealed-holder-channel-failed", "invented")) : Promise.resolve(held)));
      for (const n of [1, 2, 3]) await u.state.appendSpool(REPORT_SPOOL, line(n));
      expect([...(await u.spool.send(new Set()))]).toEqual([["rel-000000000001", "stored"]]);
      expect(u.posts).toEqual([1, 2]);
      expect(lines(u.state)).toEqual([line(2), line(3)]);
      expect(u.dropped).toEqual([]);
    }
  });

  it("every other 4xx is final: the report leaves the spool, the port hears the host's reason, and the pass goes on", async () => {
    const u = await unit((n) => Promise.resolve(n === 1 ? { status: 400, body: { error: "sealed-report-invalid", reason: "sealed-report-not-released" } } : n === 2 ? { status: 409, body: { error: "sealed-report-exists" } } : { status: 200, body: { stored: false } }));
    for (const n of [1, 2, 3]) await u.state.appendSpool(REPORT_SPOOL, line(n));
    expect([...(await u.spool.send(new Set()))]).toEqual([["rel-000000000001", "dropped"], ["rel-000000000002", "dropped"], ["rel-000000000003", "stored"]]);
    expect(u.dropped.map((heard) => `${heard.by} ${heard.reason}`)).toEqual(["host sealed-report-not-released", "host sealed-report-exists"]);
    expect(lines(u.state)).toEqual([]);
  });

  it("a report whose outcome is still spooled is held unsent; a line that is no signed report is dropped as broken", async () => {
    const u = await unit(() => Promise.resolve({ status: 201, body: null }));
    await u.state.appendSpool(REPORT_SPOOL, '{"statement":"cut by an invented cra');
    await u.state.appendSpool(REPORT_SPOOL, line(1));
    await u.state.appendSpool(REPORT_SPOOL, line(2));
    await u.spool.send(new Set(["rel-000000000001"]));
    expect(u.posts).toEqual([]);
    expect(u.dropped).toEqual([{ scope: null, op: null, by: "holder", reason: "sealed-holder-report-spool-broken" }]);
    expect(lines(u.state)).toEqual([line(1), line(2)]);
  });

  it("beyond REPORT_SPOOL_LINES the oldest reports are dropped unsent as sealed-holder-report-spool-full", async () => {
    const u = await unit(() => Promise.resolve({ status: 503, body: { error: "keyholder-busy" } }));
    for (let n = 1; n <= REPORT_SPOOL_LINES + 2; n += 1) await u.state.appendSpool(REPORT_SPOOL, line(n));
    await u.spool.send(new Set());
    expect(u.posts).toEqual([3]);
    expect(u.dropped).toEqual([1, 2].map(() => ({ scope: "acme", op: "op-aaaaaaaaaaa1", by: "holder", reason: "sealed-holder-report-spool-full" })));
    expect(u.passes).toBe(1);
    expect(lines(u.state)).toHaveLength(REPORT_SPOOL_LINES);
    expect(lines(u.state)[0]).toBe(line(3));
  });
});

describe("a cut last line, the report's end states and the host's view (issue #411, R1, R4, A)", () => {
  it("a last line cut before its newline stays a line of its own: the next report and the next outcome are kept whole", async () => {
    const u = await unit(() => Promise.resolve({ status: 201, body: null }));
    mkdirSync(join(u.state.dir, SPOOL_DIR), { recursive: true, mode: 0o700 });
    for (const name of [REPORT_SPOOL, OUTCOME_SPOOL]) writeFileSync(join(u.state.dir, SPOOL_DIR, name), '{"statement":"cut by an invented cra', { mode: 0o600 });
    await u.state.appendSpool(REPORT_SPOOL, line(1));
    await u.state.appendSpool(OUTCOME_SPOOL, line(2));
    expect(readSpool(u.state.dir, OUTCOME_SPOOL)).toEqual(['{"statement":"cut by an invented cra', line(2)]);
    expect(lines(u.state)).toEqual(['{"statement":"cut by an invented cra', line(1)]);
    await u.spool.send(new Set());
    expect(u.posts).toEqual([1]);
    expect(u.dropped).toEqual([{ scope: null, op: null, by: "holder", reason: "sealed-holder-report-spool-broken" }]);
  });

  it("report() answers lost when the state's writer refuses the report, and spooled when the pass after it fails", async () => {
    const outcomesOf = (state: OpenedState): ReleaseOutcomes =>
      new ReleaseOutcomes({ instance: "inst-a", holder: holderKeys().id, state, sign: () => Promise.reject(new Error("not signed in this test")), client: { request: () => Promise.resolve({ status: 201, body: null }) }, now: () => NOW, refused: () => undefined, held: () => undefined, unreported: () => undefined });
    const released = await holderState();
    const late = outcomesOf(released);
    await close(released);
    expect(await late.report(SignedLine.parse(JSON.parse(line(1))), "rel-000000000001")).toBe("lost");

    const broken = await holderState();
    await broken.appendSpool(OUTCOME_SPOOL, '{"statement":"cut by an invented cra');
    expect(await outcomesOf(broken).report(SignedLine.parse(JSON.parse(line(2))), "rel-000000000002")).toBe("spooled");
    expect(lines(broken)).toEqual([line(2)]);
  });

  it("the host names a release into an endpoint without its report once an hour passed, and no longer once the report landed", async () => {
    let busy = true;
    const r = await rig({ answer: (path) => (busy && path === REPORTS_PATH ? { status: 503, body: { error: "keyholder-busy" } } : null) });
    await r.wiring.toEndpoint(r.task);
    const db = r.f.stores.scopes.open("acme");
    const seen = (now: Date): string[] => unreportedReleases(db, holderKeys().id, new Date(now.getTime() - UNREPORTED_WINDOW_MS), new Date(now.getTime() - UNREPORTED_AFTER_MS)).map((release) => release.id);
    const decided = r.f.clock.now;
    expect(seen(decided)).toEqual([]);
    expect(seen(new Date(decided.getTime() + UNREPORTED_AFTER_MS + 1000))).toEqual([r.task.release_id]);
    expect(seen(new Date(decided.getTime() + UNREPORTED_WINDOW_MS + 1000))).toEqual([]);
    busy = false;
    await r.wiring.outcomes.flush();
    expect(seen(new Date(decided.getTime() + UNREPORTED_AFTER_MS + 1000))).toEqual([]);
  });
});
