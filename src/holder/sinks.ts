import { request } from "node:http";
import type { TLSSocket } from "node:tls";
import { canonicalJson } from "../sealed/chain.js";
import { REPORTS_PATH, type ReleaseTask } from "../sealed/channel.js";
import { sshSign, type SshSignResult } from "../sealed/ssh-signature.js";
import { SealedDelivery } from "../sealed/statements.js";
import { pinnedConnect, type ChannelAnswer, type HolderClient } from "./client.js";
import { HolderError, type ReleaseBlock } from "./config.js";
import { HTTPS_TIMEOUT_MS } from "./https.js";
import type { ReleaseOutcomes } from "./outcomes.js";
import type { Denied, ReleasedKind, ReleaseDecisions } from "./release.js";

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
 * before it.
 */
export async function releaseToEndpoint(input: { decisions: Pick<ReleaseDecisions, "release">; outcomes: Pick<ReleaseOutcomes, "release">; sink: Pick<EndpointSink, "handOver" | "report">; task: ReleaseTask }): Promise<EndpointRelease> {
  const result = await input.outcomes.release(input.decisions, input.task, input.sink.handOver(input.task));
  if (result.verdict === "denied") return result;
  const delivery = result.handed;
  const reported = delivery.delivered ? await input.sink.report(input.task, delivery.at) : false;
  return { verdict: "released", delivery, reported };
}
