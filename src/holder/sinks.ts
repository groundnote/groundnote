import { request } from "node:http";
import type { TLSSocket } from "node:tls";
import { canonicalJson, FUTURE_SKEW_MS } from "../sealed/chain.js";
import { REPORTS_PATH, type ReleaseTask } from "../sealed/channel.js";
import { EXPIRY_GRACE_MS, REQUEST_TTL_MS } from "../sealed/releases.js";
import { sshSign, type SshSignResult } from "../sealed/ssh-signature.js";
import { SealedDelivery } from "../sealed/statements.js";
import { pinnedConnect, type ChannelAnswer, type HolderClient } from "./client.js";
import { HolderError, type ReleaseBlock } from "./config.js";
import { HTTPS_TIMEOUT_MS } from "./https.js";
import { OUTCOMES_PATH, type ReleaseOutcomes } from "./outcomes.js";
import type { Denied, ReleasedKind, ReleaseDecisions } from "./release.js";
import type { SignedLine } from "./state.js";

/**
 * The sink `endpoint:<id>` of the always-on holder (docs/architecture.md §16.18 4i-4c). The value goes to the endpoint
 * the holder file allows under that id, over TLS pinned to the endpoint's `spki_sha256` (the server's key only, no client
 * certificate, c3), as the body `groundnote-sealed-endpoint/1`: a canonical JSON head, a newline and the value's raw
 * bytes, built in a buffer of its own and zeroed once the attempt ended (a5). It counts as reached only with a 2xx, no
 * redirect, within the time limit of `https.ts` and with an answer within its bound (d9). One attempt only (c1): a
 * failure leaves the outcome `released` and its count spent; the alarm comes with 4i-6. Once reached, the holder's signed
 * `SealedDelivery` goes to `/keyholder/v1/deliveries`, after the outcome, since the host takes it only after `released`.
 * The plaintext never travels to the host. No caller outside the tests before 4i-6.
 */

export const ENDPOINT_CONTRACT = "groundnote-sealed-endpoint/1";
/** The most of an endpoint's answer the holder reads; it is read only to see the endpoint finish, never kept. */
export const ENDPOINT_ANSWER_BYTES = 16 * 1024;
const DELIVERY_NAMESPACE = "groundnote-sealed-delivery" as const;
const SIGN_TIMEOUT_MS = 15_000;

export type EndpointCode =
  | "sealed-endpoint-unknown"
  | "sealed-endpoint-key-mismatch"
  | "sealed-endpoint-unreachable"
  | "sealed-endpoint-redirect"
  | "sealed-endpoint-status"
  | "sealed-endpoint-timeout"
  | "sealed-endpoint-answer";

/** Whether the endpoint was reached, and when; or why not. */
export type Delivery = { delivered: true; at: string } | { delivered: false; code: EndpointCode };

/** One `ssh-keygen -Y sign` with the holder's `signing_key` under `groundnote-sealed-delivery`; a test passes a double. */
export type DeliverySignPort = (bytes: Buffer) => Promise<SshSignResult>;

export function deliverySigner(input: { keygen: string; signingKey: string; signEnv: { HOME: string; SSH_AUTH_SOCK?: string } }): DeliverySignPort {
  return (bytes) => sshSign({ keygen: input.keygen, keyFile: input.signingKey, namespace: DELIVERY_NAMESPACE, bytes, env: input.signEnv, timeoutMs: SIGN_TIMEOUT_MS });
}

export interface EndpointSinkDeps {
  instance: string;
  holder: string;
  /** `release.endpoints` of the holder file: the only endpoints a value may go to. */
  endpoints: ReleaseBlock["endpoints"];
  sign: DeliverySignPort;
  client: Pick<HolderClient, "request">;
  now: () => Date;
  /** `HTTPS_TIMEOUT_MS`; a test shortens it. */
  timeoutMs?: number;
  /** Test seam: sees the body before it is sent, so a test can check that it is zeroed after the attempt. */
  observeBody?: (body: Buffer) => void;
}

type Endpoint = ReleaseBlock["endpoints"][number];

/** The head of the body: what the endpoint needs to file the value, never the value itself. */
function endpointBody(task: ReleaseTask, kind: ReleasedKind, value: Buffer): Buffer {
  const head = Buffer.from(`${canonicalJson({ contract: ENDPOINT_CONTRACT, release_id: task.release_id, op: task.op, ref: task.ref, kind, form: "value" })}\n`, "utf8");
  const body = Buffer.alloc(head.length + value.length);
  head.copy(body);
  value.copy(body, head.length);
  return body;
}

function connectCode(error: unknown, deadline: AbortSignal): EndpointCode {
  if (deadline.aborted) return "sealed-endpoint-timeout";
  if (error instanceof HolderError && error.code === "sealed-channel-key-mismatch") return "sealed-endpoint-key-mismatch";
  if (error instanceof HolderError) return "sealed-endpoint-unreachable";
  throw error;
}

function statusCode(status: number): EndpointCode | null {
  if (status >= 200 && status < 300) return null;
  return status >= 300 && status < 400 ? "sealed-endpoint-redirect" : "sealed-endpoint-status";
}

/** One POST of `body` within `ms` in all, from the handshake to the answer's end; null when the endpoint was reached. */
async function send(endpoint: Endpoint, body: Buffer, ms: number): Promise<EndpointCode | null> {
  const url = new URL(endpoint.url);
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  const port = url.port === "" ? 443 : Number(url.port);
  const deadline = new AbortController();
  const timer = setTimeout(() => {
    deadline.abort(new HolderError("sealed-holder-channel-failed", "the endpoint did not answer in time"));
  }, ms);
  try {
    let socket: TLSSocket;
    try {
      socket = await pinnedConnect({ host, port, pin: endpoint.spki_sha256, timeoutMs: ms, signal: deadline.signal });
    } catch (error) {
      return connectCode(error, deadline.signal);
    }
    return await exchange(socket, { host, port, path: `${url.pathname}${url.search}`, body, deadline: deadline.signal });
  } finally {
    clearTimeout(timer);
  }
}

function exchange(socket: TLSSocket, input: { host: string; port: number; path: string; body: Buffer; deadline: AbortSignal }): Promise<EndpointCode | null> {
  return new Promise((done) => {
    let settled = false;
    const finish = (code: EndpointCode | null): void => {
      if (settled) return;
      settled = true;
      input.deadline.removeEventListener("abort", onAbort);
      socket.destroy();
      done(code);
    };
    const onAbort = (): void => {
      finish("sealed-endpoint-timeout");
    };
    input.deadline.addEventListener("abort", onAbort, { once: true });
    const headers = { "content-type": "application/octet-stream", "content-length": String(input.body.length) };
    const req = request({ host: input.host, port: input.port, method: "POST", path: input.path, headers, createConnection: () => socket }, (res) => {
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > ENDPOINT_ANSWER_BYTES) finish("sealed-endpoint-answer");
      });
      res.on("error", () => {
        finish("sealed-endpoint-unreachable");
      });
      res.on("end", () => {
        finish(statusCode(res.statusCode ?? 0));
      });
    });
    req.on("error", () => {
      finish("sealed-endpoint-unreachable");
    });
    req.end(input.body);
  });
}

export class EndpointSink {
  constructor(private readonly deps: EndpointSinkDeps) {}

  /**
   * The hand-over of `task`'s value to its endpoint, for `ReleaseDecisions.release`: an id outside `release.endpoints`
   * sends nothing; otherwise exactly one attempt (c1). The body is zeroed once the attempt ended, also when it failed;
   * the value itself is zeroed by `release`.
   */
  handOver(task: ReleaseTask): (value: Buffer, kind: ReleasedKind) => Promise<Delivery> {
    return async (value, kind) => {
      const endpoint = this.deps.endpoints.find((known) => `endpoint:${known.id}` === task.sink);
      if (endpoint === undefined) return { delivered: false, code: "sealed-endpoint-unknown" };
      const body = endpointBody(task, kind, value);
      try {
        this.deps.observeBody?.(body);
        const code = await send(endpoint, body, this.deps.timeoutMs ?? HTTPS_TIMEOUT_MS);
        return code === null ? { delivered: true, at: this.deps.now().toISOString() } : { delivered: false, code };
      } finally {
        body.fill(0);
      }
    };
  }

  /**
   * The signed report of a reached endpoint to `/keyholder/v1/deliveries`, once; whether the host stored it (201) or
   * held the same bytes (200). A request that failed on the channel is `false`, as any other answer is.
   */
  async report(task: ReleaseTask, at: string): Promise<boolean> {
    const statement = canonicalJson(SealedDelivery.parse({ v: 1, instance: this.deps.instance, scope: task.scope, holder: this.deps.holder, release_id: task.release_id, op: task.op, sink: task.sink, delivered_at: at }));
    const signed = await this.deps.sign(Buffer.from(statement, "utf8"));
    if (!signed.ok) throw new HolderError("sealed-holder-delivery-unsigned", signed.started ? `ssh-keygen -Y sign exited with ${String(signed.exit)}` : "ssh-keygen could not be started");
    let answer: ChannelAnswer;
    try {
      answer = await this.deps.client.request("POST", REPORTS_PATH, { statement, signature: signed.signature });
    } catch (error) {
      if (error instanceof HolderError) return false;
      throw error;
    }
    return answer.status === 200 || answer.status === 201;
  }
}

/** What an `endpoint` release came to: the denial, or the delivery and whether the host took its report. */
export type EndpointRelease = Denied | { verdict: "released"; delivery: Delivery; reported: boolean };

/**
 * One release into an `endpoint`: the decision, its outcome recorded and the value handed to the endpoint once, then the
 * spool sent (`ReleaseOutcomes.release`), and only then the report of a reached endpoint, so the host holds `released`
 * before it. A report that throws a `HolderError` (its signature failed) is `reported: false` beside the delivery, so a
 * value delivered and not reported is never lost from the answer (16.18 4i-6a, w16); its event is 4i-6b's.
 */
export async function releaseToEndpoint(input: { decisions: Pick<ReleaseDecisions, "release">; outcomes: Pick<ReleaseOutcomes, "release">; sink: Pick<EndpointSink, "handOver" | "report">; task: ReleaseTask }): Promise<EndpointRelease> {
  const result = await input.outcomes.release(input.decisions, input.task, input.sink.handOver(input.task));
  if (result.verdict === "denied") return result;
  const delivery = result.handed;
  return { verdict: "released", delivery, reported: delivery.delivered ? await reportOf(input.sink, input.task, delivery.at) : false };
}

async function reportOf(sink: Pick<EndpointSink, "report">, task: ReleaseTask, at: string): Promise<boolean> {
  try {
    return await sink.report(task, at);
  } catch (error) {
    if (error instanceof HolderError) return false;
    throw error;
  }
}

/*
 * The sink `caller` of the always-on holder (docs/architecture.md §16.18 4i-5, the host's side in §16.17 4g-4). The
 * value goes to the host only as the part of one frame beside its `released` outcome: the outcome's spool line as the
 * JSON head, a newline and the value's raw bytes, built in a buffer of the sink's own and zeroed once the attempt ended,
 * also after a failure. The spool keeps the outcome only, never the value, so an outcome sent again from the spool, after
 * a restart say, carries no part; the host refuses it until the grace and then marks the request `expired` (a2). The
 * frame goes again only after `503 caller-store-full` or a lost answer, and only before the grace. No caller outside the
 * tests before 4i-6.
 */

/** The wait before the frame goes again after `503 caller-store-full` or a lost answer. */
export const CALLER_RETRY_MS = 5_000;

export type CallerCode = "sealed-caller-sink" | "sealed-caller-store-full" | "sealed-caller-unreachable" | "sealed-caller-status" | "sealed-caller-unsent";

/** Whether the host took the value (201, or 200 for a frame it stored before), or why not. */
export type CallerDelivery = { delivered: true } | { delivered: false; code: CallerCode };

/** One attempt's answer, and whether the contract lets the frame go again. */
type Attempt = { delivered: true } | { delivered: false; code: CallerCode; again: boolean };

export interface CallerSinkDeps {
  client: Pick<HolderClient, "postFrame">;
  outcomes: Pick<ReleaseOutcomes, "passWith">;
  now: () => Date;
  /** The run's end (16.18 4i-6a, w25): once aborted no frame goes again, the wait ends, and the outcome stays spooled. */
  signal: AbortSignal;
  /** `CALLER_RETRY_MS`; a test shortens it. */
  retryMs?: number;
  /** Test seam: sees each frame before it is sent, so a test can check that it is zeroed after the attempt. */
  observeBody?: (body: Buffer) => void;
}

/** The frame of 16.17 4g-4: the outcome as compact JSON, which holds no raw newline, a newline and the raw value. */
function callerFrame(line: SignedLine, value: Buffer): Buffer {
  const head = Buffer.from(`${JSON.stringify(line)}\n`, "utf8");
  const body = Buffer.alloc(head.length + value.length);
  head.copy(body);
  value.copy(body, head.length);
  return body;
}

function storeFull(answer: ChannelAnswer): boolean {
  const body = answer.body;
  return answer.status === 503 && typeof body === "object" && body !== null && "error" in body && body.error === "caller-store-full";
}

/** Waits `ms`, or less when `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((done) => {
    if (signal.aborted) {
      done();
      return;
    }
    const end = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", end);
      done();
    };
    const timer = setTimeout(end, ms);
    signal.addEventListener("abort", end, { once: true });
  });
}

/** Not sent: the outcome stays in the spool, and the frame does not go again. */
const UNSENT: { answer: null; result: Attempt } = { answer: null, result: { delivered: false, code: "sealed-caller-unsent", again: false } };

export class CallerSink {
  constructor(private readonly deps: CallerSinkDeps) {}

  /**
   * The hand-over of `task`'s value to the host, for `ReleaseDecisions.release`: the frame in the spool's order, through
   * `ReleaseOutcomes.passWith`. Again after `503 caller-store-full`, a lost answer, or while an outcome before it is not
   * settled, as long as the wait ends before the bound plus the grace; never after another answer, and never once the
   * run's signal aborted. The bound is the earlier of `expires_at` and the hand-over on the holder's own clock plus
   * `REQUEST_TTL_MS` and `FUTURE_SKEW_MS` (16.18 4i-6a, w20, k2): b3 of 4g bounds an honest `expires_at` by the request
   * plus `REQUEST_TTL_MS`, so no honest request is cut, and a host that names a far `expires_at` cannot hold the holder
   * longer. The value itself is zeroed by `release`.
   */
  handOver(task: ReleaseTask): (value: Buffer) => Promise<CallerDelivery> {
    const until = Math.min(Date.parse(task.expires_at), this.deps.now().getTime() + REQUEST_TTL_MS + FUTURE_SKEW_MS) + EXPIRY_GRACE_MS;
    return async (value) => {
      if (task.sink !== "caller") return { delivered: false, code: "sealed-caller-sink" };
      for (;;) {
        if (this.ended()) return { delivered: false, code: "sealed-caller-unsent" };
        const pass = await this.deps.outcomes.passWith(task.release_id, (line) => this.attempt(line, value, until));
        const attempt: Attempt = pass.reached ? pass.result : { delivered: false, code: "sealed-caller-unsent", again: pass.held };
        if (attempt.delivered) return attempt;
        const given: CallerDelivery = { delivered: false, code: attempt.code };
        if (!attempt.again || this.ended()) return given;
        await pause(this.deps.retryMs ?? CALLER_RETRY_MS, this.deps.signal);
        if (this.ended() || this.deps.now().getTime() >= until) return given;
      }
    };
  }

  /** Whether the run's signal aborted; read anew after every wait, since it may abort while one runs. */
  private ended(): boolean {
    return this.deps.signal.aborted;
  }

  /**
   * One frame, unless the grace was reached or the run's signal aborted meanwhile: the outcomes before it in the pass may
   * have taken until then, and the frame goes only before the grace. Not sent, the outcome stays in the spool. The answer
   * goes back to `passWith`, which settles the outcome by it.
   */
  private async attempt(line: SignedLine, value: Buffer, until: number): Promise<{ answer: ChannelAnswer | null; result: Attempt }> {
    if (this.ended() || this.deps.now().getTime() >= until) return UNSENT;
    const body = callerFrame(line, value);
    try {
      this.deps.observeBody?.(body);
      let answer: ChannelAnswer;
      try {
        answer = await this.deps.client.postFrame(OUTCOMES_PATH, body, this.deps.signal);
      } catch (error) {
        // The run ended while the frame was signed or sent: `postFrame` throws the signal's reason, which need not be a
        // `HolderError` (R1 of the 4i-6a review); the frame counts as not sent and the outcome stays in the spool.
        if (this.ended()) return UNSENT;
        if (error instanceof HolderError) return { answer: null, result: { delivered: false, code: "sealed-caller-unreachable", again: true } };
        throw error;
      }
      if (answer.status === 200 || answer.status === 201) return { answer, result: { delivered: true } };
      if (storeFull(answer)) return { answer, result: { delivered: false, code: "sealed-caller-store-full", again: true } };
      return { answer, result: { delivered: false, code: "sealed-caller-status", again: false } };
    } finally {
      body.fill(0);
    }
  }
}

/** What a `caller` release came to: the denial, or whether the host took the value. */
export type CallerRelease = Denied | { verdict: "released"; delivery: CallerDelivery };

/** One release into `caller`: the decision, its outcome spooled, and the value to the host beside it; then the spool. */
export async function releaseToCaller(input: { decisions: Pick<ReleaseDecisions, "release">; outcomes: Pick<ReleaseOutcomes, "release">; sink: Pick<CallerSink, "handOver">; task: ReleaseTask }): Promise<CallerRelease> {
  const result = await input.outcomes.release(input.decisions, input.task, input.sink.handOver(input.task));
  if (result.verdict === "denied") return result;
  return { verdict: "released", delivery: result.handed };
}
