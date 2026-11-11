import type { ServerResponse } from "node:http";
import type { MiddlewareHandler } from "hono";
import { BodyReads } from "./body-reads.js";
import { ApiError } from "./errors.js";

/**
 * From this size an answer a client does not read stays in the process: measured with Node 24 on macOS loopback, answers
 * up to 1 MiB went to the kernel's socket buffers whole and held nothing, a source of 9 MiB held 27 MiB of ArrayBuffers
 * until it was read (D432).
 */
export const LARGE_ANSWER_BYTES = 1024 * 1024;
/** Large answers a grant may have open at once: about 120 MiB for four answers of 10 MiB (D432). */
export const OPEN_ANSWERS_PER_GRANT = 4;
/** Large answers the instance holds at once: at about 30 MiB per open answer of 10 MiB, at most about 480 MiB (D432). */
export const OPEN_ANSWERS_PER_INSTANCE = 16;
/** A refused caller or instance has these answers open; one read at a common rate gives its place back within seconds. */
export const OPEN_ANSWERS_RETRY_S = 10;

/** Which bound refused a place: the caller's own, or the instance's. */
export type Refusal = "grant" | "instance";

/**
 * The bound on the answers a grant (a person on the approval channel included) has open at once, and over the instance
 * (D432). A place is taken before the answer is written and given back once the answer is sent, that is, handed to the
 * kernel whole (`finish`), or once its connection closes (`close`: the client went away, or the idle timeout of D430
 * ended it). The counting is `BodyReads` with one unit per answer, once per grant and once over the instance, so a
 * refusal names its bound. Without a socket, as through `app.request`, the answer is already in the caller's hand and
 * the place goes back at once.
 */
export class OpenAnswers {
  private readonly grants: BodyReads;
  private readonly instance: BodyReads;

  constructor(
    perGrant: number,
    instance: number = Number.POSITIVE_INFINITY,
    private readonly largeBytes = 0,
  ) {
    this.grants = new BodyReads(perGrant, Number.POSITIVE_INFINITY);
    this.instance = new BodyReads(instance, instance);
  }

  /** `undefined` when an answer of `bytes` may go out: a small one always, a large one once it has a place until it is sent. */
  hold(grant: string, bytes: number, env: unknown): Refusal | undefined {
    if (bytes < this.largeBytes) return undefined;
    const place = this.take(grant);
    if (typeof place === "string") return place;
    untilSent(env, place);
    return undefined;
  }

  /**
   * A place regardless of size, for a route that holds it while it builds its answer: the route gives it back itself,
   * or hands it to `untilSent`.
   */
  take(grant: string): (() => void) | Refusal {
    const own = this.grants.admit(grant, 1);
    if (own === undefined) return "grant";
    const shared = this.instance.admit("instance", 1);
    if (shared === undefined) {
      own.release();
      return "instance";
    }
    return () => {
      own.release();
      shared.release();
    };
  }
}

/** Calls `release` once the answer of this request is sent or its connection is closed; at once without a socket. */
export function untilSent(env: unknown, release: () => void): void {
  const outgoing = (env as { outgoing?: ServerResponse } | undefined)?.outgoing;
  if (outgoing === undefined || outgoing.closed || outgoing.destroyed || outgoing.writableFinished) {
    release();
    return;
  }
  outgoing.once("finish", release);
  outgoing.once("close", release);
}

/** `429 answers-open` for the caller's own bound, `503 answers-busy` for the instance's (D432). */
export function answersRefused(refusal: Refusal): ApiError {
  const extra = { retry_after_s: OPEN_ANSWERS_RETRY_S };
  const headers = { "retry-after": String(OPEN_ANSWERS_RETRY_S) };
  const wait = `Try again in ${String(OPEN_ANSWERS_RETRY_S)} s.`;
  if (refusal === "grant") return new ApiError(429, "answers-open", { ...extra, message: `This grant has too many large answers it has not read yet. ${wait}` }, headers);
  return new ApiError(503, "answers-busy", { ...extra, message: `The service holds too many large answers that are not read yet. ${wait}` }, headers);
}

/** The size of a finished answer: its `content-length`, else its body read once; the answer to send goes with it. */
async function sized(res: Response): Promise<{ bytes: number; res: Response }> {
  const declared = res.headers.get("content-length");
  if (declared !== null && /^\d{1,15}$/.test(declared)) return { bytes: Number(declared), res };
  if (res.body === null) return { bytes: 0, res };
  const body = new Uint8Array(await res.arrayBuffer());
  return { bytes: body.byteLength, res: new Response(body, res) };
}

/**
 * Every answer to a caller on the public listener takes a place in `answers` from `LARGE_ANSWER_BYTES` on (D432), keyed
 * by the caller's grant: a person's grant on the approval channel, a service's on the other channels. Routes without a
 * caller (health, events) answer little and to no grant. A refused answer is dropped before a byte is written; its route
 * has done its work. An event stream is not sized: its bound is the idle timeout (D430), and no route streams today.
 */
export function holdAnswers(answers: OpenAnswers): MiddlewareHandler<{ Variables: { caller: { grant: { id: string } } | undefined } }> {
  return async (c, next) => {
    await next();
    const caller = c.get("caller");
    if (caller === undefined) return;
    if (c.res.headers.get("content-type")?.startsWith("text/event-stream") === true) return;
    const { bytes, res } = await sized(c.res);
    const refusal = answers.hold(caller.grant.id, bytes, c.env);
    // Unset first: Hono's setter would copy the dropped answer's headers onto the next one.
    c.res = undefined;
    if (refusal !== undefined) throw answersRefused(refusal);
    c.res = res;
  };
}
