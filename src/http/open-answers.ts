import type { ServerResponse } from "node:http";
import type { MiddlewareHandler } from "hono";
import { BodyReads } from "./body-reads.js";
import { ApiError } from "./errors.js";

/**
 * From this size an answer a client does not read stays in the process: measured with Node 24 on macOS loopback, answers
 * up to 1 MiB went to the kernel's socket buffers whole and held nothing, a source of 9 MiB held 9 MiB of ArrayBuffers
 * until it was read (D432).
 */
export const LARGE_ANSWER_BYTES = 1024 * 1024;
/** Large answers a grant may have open at once (D432). */
export const OPEN_ANSWERS_PER_GRANT = 4;
/**
 * Bytes of large answers the instance holds unsent at once (D432). One answer alone may be larger, so an export of up to
 * `backup.max_plain_bytes` still goes out; it then holds the budget alone until it is sent.
 */
export const OPEN_ANSWER_BYTES = 256 * 1024 * 1024;
/** A refused caller or instance has these answers open; one read at a common rate gives its place back within seconds. */
export const OPEN_ANSWERS_RETRY_S = 10;

/** Which bound refused a place: the caller's own, or the instance's. */
export type Refusal = "grant" | "instance";

/**
 * The bound on the answers a grant (a person on the approval channel included) has open at once, counted in places, and
 * on the bytes of all open answers of the instance (D432). An answer that finds nothing else open passes the instance's
 * bound whatever its size. A place is taken before the answer is written and given back once the answer is sent, that
 * is, handed to the kernel whole (`finish`), or once its connection closes (`close`: the client went away, or the idle
 * timeout of D430 ended it). Without a socket, as through `app.request`, the answer is already in the caller's hand and
 * the place goes back at once.
 */
export class OpenAnswers {
  private readonly grants: BodyReads;
  private held = 0;

  constructor(
    perGrant: number,
    private readonly instanceBytes: number = Number.POSITIVE_INFINITY,
    private readonly largeBytes = 0,
  ) {
    this.grants = new BodyReads(perGrant, Number.POSITIVE_INFINITY);
  }

  /** `undefined` when an answer of `bytes` may go out: a small one always, a large one once it has a place until it is sent. */
  hold(grant: string, bytes: number, env: unknown): Refusal | undefined {
    if (bytes < this.largeBytes) return undefined;
    const place = this.take(grant, bytes);
    if (typeof place === "string") return place;
    untilSent(env, place);
    return undefined;
  }

  /** A place of `bytes` regardless of size, for a route that gives it back itself or hands it to `untilSent`. */
  take(grant: string, bytes = 1): (() => void) | Refusal {
    const own = this.grants.admit(grant, 1);
    if (own === undefined) return "grant";
    if (this.held > 0 && this.held + bytes > this.instanceBytes) {
      own.release();
      return "instance";
    }
    this.held += bytes;
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      this.held -= bytes;
      own.release();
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

/** What the middleware reads of a request: its caller, and whether the route has held its answer itself. */
export interface HeldVariables {
  caller: { grant: { id: string } } | undefined;
  answerHeld: true | undefined;
}

/**
 * Every answer to a caller on the public listener takes a place in `answers` from `LARGE_ANSWER_BYTES` on (D432), keyed
 * by the caller's grant: a person's grant on the approval channel, a service's on the other channels. Routes without a
 * caller (health, events) answer little and to no grant. A route that holds its answer itself before it writes its access
 * row sets `answerHeld` (`GET /v1/export/:scope`). A refused answer is dropped before a byte is written. An event stream
 * is not sized: its bound is the idle timeout (D430), and no route streams today.
 */
export function holdAnswers(answers: OpenAnswers): MiddlewareHandler<{ Variables: HeldVariables }> {
  return async (c, next) => {
    await next();
    const caller = c.get("caller");
    if (caller === undefined || c.get("answerHeld") === true) return;
    if (c.res.headers.get("content-type")?.startsWith("text/event-stream") === true) return;
    const { bytes, res } = await sized(c.res);
    const refusal = answers.hold(caller.grant.id, bytes, c.env);
    if (refusal === undefined) {
      if (res !== c.res) c.res = res;
      return;
    }
    // The error handler builds its answer on `c` (an approval page sets its headers there first), so `c` gets an empty
    // answer without the dropped one's headers: Hono's setter copies the old headers onto the new answer.
    c.res = new Response(null);
    for (const name of [...c.res.headers.keys()]) c.res.headers.delete(name);
    throw answersRefused(refusal);
  };
}
